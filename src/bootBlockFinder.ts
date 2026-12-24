import { logger } from "@vscode/debugadapter";
import { BreakpointCode, GdbClient, HaltEvent } from "./gdbClient";
import { formatAddress } from "./utils/strings";

/** Address of the pointer to ExecBase */
const EXEC_BASE = 4;
const LVO_DO_IO = -456;
const JMP = "4ef9";
const JMP_SIZE = 6;
const REGISTER_A1 = 9;

// struct IOStdReq
const IO_COMMAND = 28;
const IO_LENGTH = 36;
const IO_DATA = 40;
const IO_OFFSET = 44;
const IO_SIZE = 48;
const CMD_READ = 2;

const BOOT_BLOCK_SIZE = 1024;
/** Type of disk, checksum and root block */
const BOOT_BLOCK_HEADER = 12;

/**
 * Finds the boot block of a floppy, from the reset of the Amiga.
 *
 * The system loads it at any address. It always reads it with DoIO of exec.library: a breakpoint
 * there gives its address. This function is not known at the reset, so the writes of ExecBase,
 * then of the jump of DoIO in the library, are watched first.
 */
export class BootBlockFinder {
  /** Address of the jump of DoIO being watched */
  private watched?: number;
  private doIo?: number;
  private entry?: number;

  constructor(private gdb: GdbClient) {}

  public async start(): Promise<void> {
    await this.gdb.setBreakpoint(EXEC_BASE, BreakpointCode.WRITE, 4);
  }

  /**
   * Handles a stop of the CPU
   * @returns "entry" at the first instruction of the boot block, "internal" for a stop caused by
   * the search: the execution must continue, undefined for any other stop
   */
  public async handleStop(
    pc: number,
    { watchAddress }: HaltEvent
  ): Promise<"entry" | "internal" | undefined> {
    if (watchAddress !== undefined) {
      const isIn = (address: number | undefined, size: number) =>
        address !== undefined &&
        watchAddress >= address &&
        watchAddress < address + size;
      if (!isIn(EXEC_BASE, 4) && !isIn(this.watched, JMP_SIZE)) {
        return undefined;
      }
      await this.findDoIo();
      return "internal";
    }
    if (pc === this.entry) {
      await this.stop();
      return "entry";
    }
    if (pc === this.doIo) {
      await this.checkRequest();
      return "internal";
    }
    return undefined;
  }

  private async stop() {
    await this.gdb.removeBreakpoint(EXEC_BASE, BreakpointCode.WRITE, 4);
    await this.watch(undefined);
    this.doIo = await this.moveBreakpoint(this.doIo, undefined);
    this.entry = await this.moveBreakpoint(this.entry, undefined);
  }

  private async findDoIo() {
    const base = await this.readLong(EXEC_BASE);
    // Other values are written by the test of the memory
    if (base % 2 || base < 0x400 || base >= 0x80000000) {
      return;
    }
    const vector = base + LVO_DO_IO;
    let code: string;
    try {
      code = await this.gdb.readMemory(vector, JMP_SIZE);
    } catch (_) {
      return; // Not in memory
    }
    const target = parseInt(code.substring(4), 16);
    if (code.substring(0, 4).toLowerCase() === JMP && target) {
      logger.log(`[BOOT] DoIO at ${formatAddress(target)}`);
      this.doIo = await this.moveBreakpoint(this.doIo, target);
    }
    // The jump can still be written, or changed. Kickstart 1.x writes its address before its opcode.
    await this.watch(vector);
  }

  /** Is it the read of the boot block? */
  private async checkRequest() {
    const request = await this.gdb.getRegister(REGISTER_A1);
    const data = Buffer.from(
      await this.gdb.readMemory(request, IO_SIZE),
      "hex"
    );
    if (
      data.readUInt16BE(IO_COMMAND) === CMD_READ &&
      data.readUInt32BE(IO_OFFSET) === 0 &&
      data.readUInt32BE(IO_LENGTH) >= BOOT_BLOCK_SIZE
    ) {
      const entry = data.readUInt32BE(IO_DATA) + BOOT_BLOCK_HEADER;
      logger.log(`[BOOT] Boot block code at ${formatAddress(entry)}`);
      this.entry = await this.moveBreakpoint(this.entry, entry);
    }
  }

  private async watch(address?: number) {
    if (address === this.watched) return;
    if (this.watched !== undefined) {
      await this.gdb.removeBreakpoint(
        this.watched,
        BreakpointCode.WRITE,
        JMP_SIZE
      );
    }
    this.watched = address;
    if (address !== undefined) {
      await this.gdb.setBreakpoint(address, BreakpointCode.WRITE, JMP_SIZE);
    }
  }

  private async moveBreakpoint(from?: number, to?: number) {
    if (from !== to) {
      if (from !== undefined) await this.gdb.removeBreakpoint(from);
      if (to !== undefined) await this.gdb.setBreakpoint(to);
    }
    return to;
  }

  private async readLong(address: number): Promise<number> {
    return parseInt(await this.gdb.readMemory(address, 4), 16);
  }
}
