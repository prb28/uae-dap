import { StackFrame, Source, Handles } from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";

import { disassemble } from "./cpuDisassembler";
import { DEFAULT_FRAME_INDEX, GdbClient } from "../gdbClient";
import { disassembleCopper } from "./copperDisassembler";
import { formatAddress, formatHexadecimal, splitLines } from "../utils/strings";
import VariableManager from "../variableManager";
import {
  DisassembledFile,
  disassembledFileToPath,
  disassembledFileFromPath,
} from "./disassembledFile";
import SourceMap from "../sourceMap";
import { basename } from "path";
import { Mutex } from "async-mutex";
import { Threads } from "../hardware";
import { StackPosition } from "../stackManager";

export interface DisassembledLine {
  text: string;
  isCopper: boolean;
}

/** Size of the longest 68000 instruction */
const MAX_CPU_INSTRUCTION_SIZE = 10;
const COPPER_INSTRUCTION_SIZE = 4;
/** Instructions of a listing shown for code outside of the program, and those before the PC */
const LISTING_INSTRUCTIONS = 500;
const LISTING_INSTRUCTIONS_BEFORE = 100;
const MAX_LISTINGS = 20;
/** Address of an instruction that could not be disassembled: VS Code ignores it */
const INVALID_ADDRESS = "-1";

/** Disassembled code outside of the program, kept while the execution stays in it */
interface Listing {
  file: DisassembledFile;
  /** Index and bytes of the instructions, by address */
  instructions: Map<number, { index: number; bytes: string }>;
}

function invalidInstructions(
  count: number
): DebugProtocol.DisassembledInstruction[] {
  return Array.from({ length: Math.max(0, count) }, () => ({
    address: INVALID_ADDRESS,
    instruction: "-------",
  }));
}

function padInstructions(
  instructions: DebugProtocol.DisassembledInstruction[],
  count: number
): DebugProtocol.DisassembledInstruction[] {
  return [...instructions, ...invalidInstructions(count - instructions.length)];
}

/**
 * Text of instructions, one by line: address, bytes and instruction, in columns
 */
export function formatInstructions(
  instructions: DebugProtocol.DisassembledInstruction[]
): string {
  const width = Math.max(
    0,
    ...instructions.map((i) => i.instructionBytes?.length ?? 0)
  );
  return instructions
    .map(({ address, instructionBytes = "", instruction }) =>
      width
        ? `${address}: ${instructionBytes.padEnd(width)}  ${instruction}`
        : `${address}: ${instruction}`
    )
    .join("\n");
}

export class DisassemblyManager {
  private sourceHandles = new Handles<DisassembledFile>();
  /** References of the files by name: a new one opens a new editor */
  private sourceReferences = new Map<string, number>();
  private listings: Listing[] = [];
  private listingMutex = new Mutex();
  protected lineCache = new Map<
    number,
    DisassembledLine & { memory: string }
  >();

  public constructor(
    private gdb: GdbClient,
    private variables: VariableManager,
    private sourceMap: SourceMap
  ) {}

  /**
   * Disassemble memory to CPU or Copper instructions
   *
   * Without a segmentId, the reply follows the DAP disassemble request: exactly instructionCount
   * instructions, the one at index i being the (instructionOffset + i)th from the instruction at
   * memoryReference + offset. VS Code's Disassembly View relies on it to find the instruction of the
   * PC. Instructions that cannot be disassembled are given the address -1, which it ignores.
   */
  public async disassemble(
    args: DebugProtocol.DisassembleArguments & DisassembledFile
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    if (
      args.segmentId === undefined &&
      !args.memoryReference &&
      !args.instructionCount
    ) {
      throw new Error(`Unable to disassemble; invalid parameters ${args}`);
    }

    let instructions: DebugProtocol.DisassembledInstruction[];
    if (args.segmentId !== undefined) {
      instructions = await this.disassembleSegment(args.segmentId);
    } else {
      // Check whether memoryReference points to previously disassembled copper lines if not specified.
      const isCopper =
        args.copper ?? this.isCopperLine(parseInt(args.memoryReference));
      const address = await this.evaluateAddress(
        args.memoryReference,
        isCopper
      );
      if (address === undefined) {
        throw new Error("Unable to resolve address expression void returned");
      }
      instructions = await (isCopper
        ? this.disassembleCopperRange
        : this.disassembleCpuRange
      ).call(
        this,
        address + (args.offset ?? 0),
        args.instructionOffset ?? 0,
        args.instructionCount
      );
    }

    // Add source line data to instructions
    for (const instruction of instructions) {
      if (instruction.address === INVALID_ADDRESS) {
        continue;
      }
      try {
        const line = this.sourceMap.lookupAddress(
          parseInt(instruction.address)
        );
        const filename = line.path;
        instruction.location = new Source(basename(filename), filename);
        instruction.line = line.line;
      } catch (_) {
        // Not found
      }
    }
    return instructions;
  }

  /**
   * count copper instructions, from the (instructionOffset)th one from address
   */
  private async disassembleCopperRange(
    address: number,
    instructionOffset: number,
    count: number
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    let first = address + instructionOffset * COPPER_INSTRUCTION_SIZE;
    const instructions = invalidInstructions(
      Math.min(count, Math.max(0, Math.ceil(-first / COPPER_INSTRUCTION_SIZE)))
    );
    first += instructions.length * COPPER_INSTRUCTION_SIZE;
    const remaining = count - instructions.length;
    if (remaining > 0) {
      try {
        instructions.push(
          ...(
            await this.disassembleAddress(
              first,
              remaining * COPPER_INSTRUCTION_SIZE,
              true
            )
          ).slice(0, remaining)
        );
      } catch (_) {
        // Unreadable memory
      }
    }
    return padInstructions(instructions, count);
  }

  /**
   * count CPU instructions, from the (instructionOffset)th one from the instruction at address
   */
  private async disassembleCpuRange(
    address: number,
    instructionOffset: number,
    count: number
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    const instructions: DebugProtocol.DisassembledInstruction[] = [];
    if (instructionOffset < 0) {
      const before = await this.disassembleCpuBefore(
        address,
        -instructionOffset
      );
      instructions.push(...before.slice(0, count));
    }
    const remaining = count - instructions.length;
    if (remaining > 0) {
      const skipped = Math.max(0, instructionOffset);
      const after = await this.disassembleCpuFrom(address, skipped + remaining);
      instructions.push(...after.slice(skipped));
    }
    return instructions;
  }

  /**
   * count CPU instructions, the first one at address
   */
  private async disassembleCpuFrom(
    address: number,
    count: number
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    let instructions: DebugProtocol.DisassembledInstruction[] = [];
    try {
      const memory = await this.gdb.readMemory(
        address,
        count * MAX_CPU_INSTRUCTION_SIZE
      );
      instructions = (await disassemble(memory, address)).instructions;
    } catch (_) {
      // Unreadable memory
    }
    return padInstructions(instructions.slice(0, count), count);
  }

  /**
   * The count CPU instructions ending just before the one at address
   *
   * Instructions have different sizes: where they start before an address is not known.
   * The disassembly starts at the segment of the program holding the address, or else far enough
   * before it to find again the instruction boundaries, and is kept if an instruction starts at
   * address.
   */
  private async disassembleCpuBefore(
    address: number,
    count: number
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    if (count <= 0) {
      return [];
    }
    const start = Math.max(0, address - count * MAX_CPU_INSTRUCTION_SIZE);
    let instructions: DebugProtocol.DisassembledInstruction[] | undefined;

    const segmentStart = this.segmentStart(address);
    if (segmentStart !== undefined && segmentStart > start) {
      const inSegment = await this.disassembleCpuUpTo(segmentStart, address);
      if (inSegment) {
        const missing = count - inSegment.length;
        instructions =
          missing > 0
            ? [
                ...(await this.disassembleCpuBefore(segmentStart, missing)),
                ...inSegment,
              ]
            : inSegment;
      }
    }
    for (
      let skipped = 0;
      !instructions &&
      skipped < MAX_CPU_INSTRUCTION_SIZE &&
      start + skipped < address;
      skipped += 2
    ) {
      instructions = await this.disassembleCpuUpTo(start + skipped, address);
    }
    if (!instructions && start < address) {
      // Data before address, such as the header of a segment
      instructions = await this.disassembleCpuUpTo(start, address, true);
    }
    instructions = (instructions ?? []).slice(-count);
    return [
      ...invalidInstructions(count - instructions.length),
      ...instructions,
    ];
  }

  /**
   * The CPU instructions from start to address, if one of them starts at address
   */
  private async disassembleCpuUpTo(
    start: number,
    address: number,
    cutAtAddress = false
  ): Promise<DebugProtocol.DisassembledInstruction[] | undefined> {
    try {
      const memory = await this.gdb.readMemory(
        start,
        address - start + MAX_CPU_INSTRUCTION_SIZE
      );
      const { instructions } = await disassemble(memory, start);
      const index = instructions.findIndex(
        (instruction) => parseInt(instruction.address) >= address
      );
      if (index < 0) {
        return undefined;
      }
      if (parseInt(instructions[index].address) === address) {
        return instructions.slice(0, index);
      }
      if (!cutAtAddress) {
        return undefined;
      }
      // The instruction before address overlaps it: its words are data
      const before = instructions.slice(0, index - 1);
      for (
        let wordAddress = parseInt(instructions[index - 1].address);
        wordAddress < address;
        wordAddress += 2
      ) {
        const wordOffset = (wordAddress - start) * 2;
        const word = memory.substring(wordOffset, wordOffset + 4);
        before.push({
          address: formatHexadecimal(wordAddress),
          instruction: "dc.w".padEnd(10) + "$" + word,
          instructionBytes: `${word.substring(0, 2)} ${word.substring(2)}`,
        });
      }
      return before;
    } catch (_) {
      return undefined;
    }
  }

  /**
   * Start of the segment of the program holding address, if it is not its first byte
   */
  private segmentStart(address: number): number | undefined {
    return this.sourceMap
      .getSegmentsInfo()
      .find((s) => s.address < address && address < s.address + s.size)
      ?.address;
  }

  /**
   * Get disassembled file contents by source reference
   */
  public async getDisassembledFileContentsByRef(
    ref: number
  ): Promise<string | undefined> {
    const dAsmFile = this.getSourceByReference(ref);
    if (dAsmFile) {
      return this.getDisassembledFileContents(dAsmFile);
    }
  }

  /**
   * Get disassembled content for a .dgasm file path
   *
   * The filename contains tokens for the disassemble options
   */
  public async getDisassembledFileContentsByPath(
    path: string
  ): Promise<string> {
    const dAsmFile = disassembledFileFromPath(path);
    return this.getDisassembledFileContents(dAsmFile);
  }

  /**
   * Get text content for a disassembled source file
   */
  public async getDisassembledFileContents(
    dAsmFile: DisassembledFile
  ): Promise<string> {
    const instructions = await this.disassemble({
      memoryReference: "",
      instructionCount: 100,
      ...dAsmFile,
    });
    return formatInstructions(instructions);
  }

  public async disassembleLine(
    pc: number,
    threadId: number
  ): Promise<DisassembledLine> {
    let text = formatAddress(pc) + ": ";
    const isCopper = threadId === Threads.COPPER;
    try {
      const memory = await this.gdb.readMemory(pc, 10);
      // Other code can have been loaded there
      const cached = this.lineCache.get(pc);
      if (cached?.memory === memory && cached.isCopper === isCopper) {
        return cached;
      }
      if (isCopper) {
        // Copper thread
        const lines = disassembleCopper(memory);
        text += lines[0].toString().split("    ")[0];
      } else {
        // CPU thread
        const { code } = await disassemble(memory, pc);
        const lines = splitLines(code);
        let selectedLine = lines.find((l) => l.trim().length) ?? lines[0];
        const elms = selectedLine.split("  ");
        if (elms.length > 2) {
          selectedLine = elms[2];
        }
        text += selectedLine.trim().replace(/\s\s+/g, " ");
      }
      this.lineCache.set(pc, { text, isCopper, memory });
    } catch (err) {
      console.error("Error ignored: " + (err as Error).message);
    }

    return { text, isCopper };
  }

  public isCopperLine(pc: number): boolean {
    const cached = this.lineCache.get(pc);
    return cached?.isCopper === true;
  }

  /**
   * Stack frame showing the disassembled code
   *
   * VS Code asks twice for the stack at each stop, at the same time: one after the other, for both
   * to have the same listing.
   */
  public getStackFrame(
    stackPosition: StackPosition,
    threadId: number
  ): Promise<StackFrame> {
    return this.listingMutex.runExclusive(() =>
      this.createStackFrame(stackPosition, threadId)
    );
  }

  private async createStackFrame(
    stackPosition: StackPosition,
    threadId: number
  ): Promise<StackFrame> {
    const address = stackPosition.pc;
    const { text, isCopper } = await this.disassembleLine(address, threadId);

    const dAsmFile: DisassembledFile = {
      copper: isCopper,
      stackFrameIndex: stackPosition.index,
      instructionCount: LISTING_INSTRUCTIONS,
    };

    let label = text.replace(/\s+/g, " ");
    let line = 1;

    let segmentIndex = -1;
    let segmentOffset = 0;
    try {
      const location = this.sourceMap.lookupAddress(address);
      segmentIndex = location.segmentIndex;
      segmentOffset = location.segmentOffset;
    } catch (_) {
      // Not found
    }

    // is the pc on a opened segment ?
    if (segmentIndex >= 0 && !isCopper) {
      dAsmFile.segmentId = segmentIndex;
      line = await this.getLineNumberInDisassembledSegment(
        segmentIndex,
        segmentOffset
      );
    } else {
      dAsmFile.memoryReference = "$" + address.toString(16);
      if (isCopper) {
        // Search for selected copper list
        const cop1Addr = await this.getCopperAddress(1);
        const cop2Addr = await this.getCopperAddress(2);
        const lineInCop1 = cop1Addr
          ? Math.floor((address - cop1Addr + 4) / 4)
          : -1;
        const lineInCop2 = cop2Addr
          ? Math.floor((address - cop2Addr + 4) / 4)
          : -1;

        if (
          lineInCop1 >= 0 &&
          (lineInCop2 === -1 || lineInCop1 <= lineInCop2)
        ) {
          dAsmFile.memoryReference = "1";
          line = lineInCop1;
          label = "cop1";
        } else if (lineInCop2 >= 0) {
          dAsmFile.memoryReference = "2";
          line = lineInCop2;
          label = "cop2";
        }
        dAsmFile.instructionCount = line + 499;
      } else {
        const listing =
          (await this.findListing(address)) ??
          (stackPosition.index === DEFAULT_FRAME_INDEX
            ? await this.createListing(address, stackPosition.index)
            : undefined);
        if (listing) {
          Object.assign(dAsmFile, listing.file);
          line = (listing.instructions.get(address)?.index ?? 0) + 1;
        }
      }
    }

    const sf = new StackFrame(stackPosition.index, label);
    sf.instructionPointerReference = formatHexadecimal(address);
    const filename = disassembledFileToPath(dAsmFile);
    sf.source = new Source(filename, filename);
    let reference = this.sourceReferences.get(filename);
    if (reference === undefined) {
      reference = this.sourceHandles.create(dAsmFile);
      this.sourceReferences.set(filename, reference);
    }
    sf.source.sourceReference = reference;
    sf.line = line;

    return sf;
  }

  /**
   * The last listing with an instruction at address, if this code did not change
   */
  private async findListing(address: number): Promise<Listing | undefined> {
    for (const listing of [...this.listings]) {
      const instruction = listing.instructions.get(address);
      if (!instruction) {
        continue;
      }
      const { bytes } = instruction;
      const memory = await this.gdb.readMemory(address, bytes.length / 2);
      if (memory.toLowerCase() === bytes.toLowerCase()) {
        return listing;
      }
      // Other code was loaded: its text must be asked again
      this.listings = this.listings.filter((l) => l !== listing);
      this.sourceReferences.delete(disassembledFileToPath(listing.file));
    }
  }

  /**
   * Disassemble the code around address
   */
  private async createListing(
    address: number,
    stackFrameIndex: number
  ): Promise<Listing | undefined> {
    const before = (
      await this.disassembleCpuBefore(address, LISTING_INSTRUCTIONS_BEFORE)
    ).find((i) => i.address !== INVALID_ADDRESS);
    // The listing is identified by its start: the instructions must be the same from there
    for (const start of [before && parseInt(before.address), address]) {
      if (start === undefined) {
        continue;
      }
      const instructions: Listing["instructions"] = new Map();
      const disassembled = await this.disassembleCpuFrom(
        start,
        LISTING_INSTRUCTIONS
      );
      disassembled.forEach((instruction, index) => {
        if (instruction.address !== INVALID_ADDRESS) {
          instructions.set(parseInt(instruction.address), {
            index,
            bytes: (instruction.instructionBytes ?? "").replace(/ /g, ""),
          });
        }
      });
      if (instructions.has(address)) {
        const file: DisassembledFile = {
          copper: false,
          stackFrameIndex,
          memoryReference: "$" + start.toString(16),
          instructionCount: LISTING_INSTRUCTIONS,
        };
        const listing = { file, instructions };
        this.sourceReferences.delete(disassembledFileToPath(file));
        this.listings = [listing, ...this.listings].slice(0, MAX_LISTINGS);
        return listing;
      }
    }
  }

  public getSourceByReference(ref: number): DisassembledFile | undefined {
    return this.sourceHandles.get(ref);
  }

  public async disassembleSegment(
    segmentId: number
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    // ask for memory dump
    const { address, size } = this.sourceMap.getSegmentInfo(segmentId);
    const memory = await this.gdb.readMemory(address, size);
    // disassemble the code
    const { instructions } = await disassemble(memory, address);
    return instructions;
  }

  public async disassembleAddressExpression(
    addressExpression: string,
    length: number,
    offset: number | undefined,
    isCopper: boolean
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    let address = await this.evaluateAddress(addressExpression, isCopper);
    if (address === undefined) {
      throw new Error("Unable to resolve address expression void returned");
    }
    if (offset) {
      address += offset;
    }
    return this.disassembleAddress(address, length, isCopper);
  }

  public async disassembleAddress(
    address: number,
    length: number,
    isCopper?: boolean
  ): Promise<DebugProtocol.DisassembledInstruction[]> {
    const memory = await this.gdb.readMemory(address, length);
    if (isCopper) {
      return disassembleCopper(memory).map((inst, i) => ({
        instructionBytes: inst.getInstructionBytes(),
        address: formatHexadecimal(address + i * 4),
        instruction: inst.toString(),
      }));
    } else {
      // disassemble the code
      const { instructions } = await disassemble(memory, address);
      return instructions;
    }
  }

  public async getAddressForFileEditorLine(
    filePath: string,
    lineNumber: number
  ): Promise<number> {
    let instructions: null | DebugProtocol.DisassembledInstruction[] = null;
    if (lineNumber > 0) {
      const dAsmFile = disassembledFileFromPath(filePath);
      if (dAsmFile.segmentId !== undefined) {
        instructions = await this.disassembleSegment(dAsmFile.segmentId);
      } else {
        // Path from outside segments
        if (dAsmFile.memoryReference && dAsmFile.instructionCount) {
          instructions = await this.disassemble({
            ...dAsmFile,
            memoryReference: dAsmFile.memoryReference,
            instructionCount: dAsmFile.instructionCount,
          });
        }
      }
      if (instructions) {
        const searchedLN = lineNumber - 1;
        if (searchedLN < instructions.length) {
          const { address } = instructions[searchedLN];
          if (address === INVALID_ADDRESS) {
            throw new Error(`Searched line ${lineNumber} has no instruction`);
          }
          return parseInt(address, 16);
        } else {
          throw new Error(
            `Searched line ${searchedLN} greater than file "${filePath}" length: ${instructions.length}`
          );
        }
      } else {
        throw new Error(`Searched line ${lineNumber} has no instructions`);
      }
    } else {
      throw new Error(`Invalid line number: '${lineNumber}'`);
    }
  }

  private async getLineNumberInDisassembledSegment(
    segmentId: number,
    offset: number
  ): Promise<number> {
    const { address, size } = this.sourceMap.getSegmentInfo(segmentId);
    const memory = await this.gdb.readMemory(address, size);
    const { instructions } = await disassemble(memory);
    const index = instructions.findIndex(
      (instr) => parseInt(instr.address) === offset
    );
    return index + 1;
  }

  private evaluateAddress(addressExpression: string, isCopper?: boolean) {
    if (isCopper && (addressExpression === "1" || addressExpression === "2")) {
      // Retrieve the copper address
      return this.getCopperAddress(parseInt(addressExpression));
    } else {
      return this.variables.evaluate(addressExpression);
    }
  }

  private async getCopperAddress(copperIndex: number): Promise<number> {
    const copperHigh = copperIndex === 1 ? 0xdff080 : 0xdff084;
    const memory = await this.gdb.readMemory(copperHigh, 4);
    return parseInt(memory, 16);
  }
}
