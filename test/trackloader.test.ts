/**
 * Debugs a program loaded from the tracks of a floppy, without AmigaDOS, in the real emulators.
 * Opt in with UAE_INTEGRATION=1 for the bundled ones, and WINUAE6_BIN=<path of WinUAE 6.1 or later>,
 * after `npm run build`: it uses their AROS ROM.
 */
import { DebugClient } from "@vscode/debugadapter-testsupport";
import { DebugProtocol } from "@vscode/debugprotocol";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const fixtures = join(__dirname, "fixtures", "trackloader");
const winuae6 = process.env.WINUAE6_BIN;
const emulators: string[] = [];
if (process.env.UAE_INTEGRATION === "1") {
  emulators.push(...(process.platform === "win32" ? ["winuae"] : []), "fs-uae");
}
if (winuae6) {
  emulators.push("winuae6");
}
const describeLive = emulators.length ? describe : describe.skip;

/** Disk with a boot block, and the program on the next sectors */
function createDisk(): Buffer {
  const disk = Buffer.alloc(901120);
  readFileSync(join(fixtures, "boot.bin")).copy(disk);
  readFileSync(join(fixtures, "game.bin")).copy(disk, 1024);
  let sum = 0;
  for (let i = 0; i < 1024; i += 4) {
    sum += disk.readUInt32BE(i);
    if (sum > 0xffffffff) sum -= 0xffffffff; // The carry is added
  }
  disk.writeUInt32BE(~sum >>> 0, 4);
  return disk;
}

describeLive.each(emulators.length ? emulators : ["none"])(
  "trackloader with %s",
  (emulatorType) => {
    // The debug information of the program has a relative path
    const source = { path: "game.s", name: "game.s" };
    const LINE = { start: 6, second: 7, bsr: 11, bra: 12, store: 17 };
    let dc: DebugClient;
    let dir: string;

    jest.setTimeout(60000);

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "trackloader-"));
      writeFileSync(join(dir, "disk.adf"), createDisk());
      dc = new DebugClient(
        "node",
        join(__dirname, "..", "out", "src", "debugAdapter.js"),
        "amiga-assembly"
      );
      await dc.start();
    });

    afterEach(async () => {
      await dc.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    async function launch(
      stopOnEntry: boolean,
      lines: number[] = [],
      args: object = {}
    ) {
      const initialized = dc.waitForEvent("initialized", 60000);
      await dc.initializeRequest();
      await dc.launchRequest({
        program: join(fixtures, "game"),
        floppy: join(dir, "disk.adf"),
        segments: ["0x40000", "$40034"],
        emulatorType,
        emulatorArgs:
          emulatorType === "fs-uae"
            ? ["--amiga_model=A500"]
            : ["-s", "quickstart=a500,1"],
        emulatorBin: emulatorType === "winuae6" ? winuae6 : undefined,
        // The port of the bundled WinUAE cannot be changed
        serverPort: { winuae: 2345, "fs-uae": 2346 }[emulatorType],
        stopOnEntry,
        ...args,
      } as DebugProtocol.LaunchRequestArguments);
      await initialized;
      const { body } = await dc.setBreakpointsRequest({
        source,
        breakpoints: lines.map((line) => ({ line })),
      });
      expect(body.breakpoints.every((b) => b.verified)).toBe(true);
    }

    /** Does something that stops the program, and gives the line */
    async function run(action: () => Promise<unknown>, reason: string) {
      const event = dc.waitForEvent("stopped", 50000);
      await action();
      expect((await event).body.reason).toBe(reason);
      return (await frames())[0].line;
    }

    async function frames() {
      const { body } = await dc.stackTraceRequest({ threadId: 1 });
      return body.stackFrames;
    }

    async function evaluate(expression: string) {
      const { body } = await dc.evaluateRequest({
        expression,
        frameId: (await frames())[0].id,
        context: "watch",
      });
      return body.result;
    }

    const start = () => dc.configurationDoneRequest();
    const next = () => dc.nextRequest({ threadId: 1 });
    const resume = () => dc.continueRequest({ threadId: 1 });

    it("stops on entry once, then steps", async () => {
      await launch(true);
      expect(await run(start, "entry")).toBe(LINE.start);
      expect(await run(next, "step")).toBe(LINE.second);
      await dc.setBreakpointsRequest({
        source,
        breakpoints: [{ line: LINE.bsr }],
      });
      expect(await run(resume, "breakpoint")).toBe(LINE.bsr);
      // Over the subroutine
      expect(await run(next, "step")).toBe(LINE.bra);
      expect(parseInt(await evaluate("d0"))).toBe(1);
    });

    it("stops at breakpoints set before the boot", async () => {
      await launch(false, [LINE.store]);
      expect(await run(start, "breakpoint")).toBe(LINE.store);
      expect(parseInt(await evaluate("a0 + 0"))).toBe(0x40038);
      expect(await run(resume, "breakpoint")).toBe(LINE.store);
      expect(parseInt(await evaluate("d0"))).toBe(2);
    });

    it("catches the exceptions of the program", async () => {
      await launch(false, [LINE.start]);
      expect(await run(start, "breakpoint")).toBe(LINE.start);
      // ILLEGAL in the subroutine
      await dc.customRequest("writeMemory", {
        memoryReference: "0x40028",
        data: Buffer.from("4afc", "hex").toString("base64"),
      });
      await run(resume, "exception");
    });

    describe("without the program", () => {
      const noProgram = { program: undefined, segments: undefined };
      const pc = async () =>
        parseInt((await frames())[0].instructionPointerReference ?? "");
      const instructions = async (address: number, count: number) => {
        const { body } = await dc.customRequest("disassemble", {
          memoryReference: "0x" + address.toString(16),
          instructionCount: count,
        });
        return body.instructions.map((i: { instruction: string }) =>
          i.instruction.replace(/ +/, " ")
        );
      };

      it("stops at the start of the boot block, then in the program", async () => {
        await launch(true, [], noProgram);
        await run(start, "entry");
        const address = await pc();
        expect(await instructions(address, 1)).toEqual(["move.w #$2, $1c(a1)"]);
        await run(next, "step");
        expect(await pc()).toBe(address + 6);
        const breakpoints = [{ instructionReference: "0x40012" }];
        await dc.customRequest("setInstructionBreakpoints", { breakpoints });
        await run(resume, "instruction breakpoint");
        expect(await pc()).toBe(0x40012);
      });

      it("shows the code where the program is paused", async () => {
        await launch(false, [], noProgram);
        await start();
        // The boot takes some seconds of the Amiga
        await new Promise((resolve) => setTimeout(resolve, 20000));
        await run(() => dc.pauseRequest({ threadId: 1 }), "pause");
        const address = await pc();
        expect(address).toBeGreaterThanOrEqual(0x40012);
        expect(address).toBeLessThan(0x40034);
        expect((await instructions(0x40012, 1))[0]).toBe("addq.w #$1, d0");
      });

      it("keeps the same listing while stepping", async () => {
        await launch(true, [], { ...noProgram, entryPoint: "$40008" });
        await run(start, "entry");
        // VS Code asks twice for the stack at the same time
        const [[first], [same]] = await Promise.all([frames(), frames()]);
        expect(same.source).toEqual(first.source);
        // move, moveq, addq, bsr
        const addresses: number[] = [];
        for (let i = 0; i < 5; i++) {
          await run(next, "step");
          addresses.push(await pc());
        }
        // Over the subroutine, then back in the loop
        expect(addresses.slice(-3)).toEqual([0x40014, 0x40016, 0x40012]);
        const [last] = await frames();
        expect(last.source).toEqual(first.source);
        expect(last.line).toBe(first.line + 2);
        const { body } = await dc.sourceRequest({
          sourceReference: last.source?.sourceReference ?? 0,
        });
        expect(body.content.split("\n")[last.line - 1]).toMatch(
          /40012: 52 40 +addq/
        );
        expect(last.name).toContain("addq.w");
      });

      it("answers the requests sent just after a step", async () => {
        await launch(true, [], { ...noProgram, entryPoint: "$40008" });
        await run(start, "entry");
        for (let i = 0; i < 10; i++) {
          const others = [0, 3, 8, 15].map(async (delay) => {
            await new Promise((resolve) => setTimeout(resolve, delay));
            return frames().catch((err: Error) => {
              // The server of WinUAE 6.1 refuses them at once while the program is running
              if (
                emulatorType === "winuae6" &&
                /is running/.test(err.message)
              ) {
                return [];
              }
              throw err;
            });
          });
          await run(next, "step");
          const stacks = await Promise.all(others);
          const answered = stacks.filter((stack) => stack.length > 0);
          expect(answered.length).toBeGreaterThanOrEqual(
            emulatorType === "winuae6" ? 0 : others.length
          );
          expect((await frames()).length).toBeGreaterThan(0);
        }
      });

      it("can be paused in a step over that does not end", async () => {
        await launch(true, [], { ...noProgram, entryPoint: "$40014" });
        await run(start, "entry");
        // bra to itself in the subroutine
        await dc.customRequest("writeMemory", {
          memoryReference: "0x40028",
          data: Buffer.from("60fe", "hex").toString("base64"),
        });
        const continued = dc.waitForEvent("continued", 5000);
        const paused = run(next, "pause");
        await new Promise((resolve) => setTimeout(resolve, 1000));
        // Otherwise VS Code gives the focus to the copper, and pauses it
        expect((await continued).body.allThreadsContinued).toBe(true);
        await dc.pauseRequest({ threadId: 1 });
        await paused;
        expect(await pc()).toBe(0x40028);
        await run(() => dc.stepInRequest({ threadId: 1 }), "step");
        expect(await pc()).toBe(0x40028);
      });

      it("stops at the entry point", async () => {
        await launch(true, [], { ...noProgram, entryPoint: "$40000" });
        await run(start, "entry");
        expect(await pc()).toBe(0x40000);
      });
    });

    it("keeps a breakpoint set on the entry", async () => {
      await launch(true, [LINE.start, LINE.store]);
      expect(await run(start, "entry")).toBe(LINE.start);
      expect(await run(resume, "breakpoint")).toBe(LINE.store);
    });
  }
);
