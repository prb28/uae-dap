import { DebugProtocol } from "@vscode/debugprotocol";
import {
  LaunchRequestArguments,
  parseSegments,
  UAEDebugSession,
} from "../src/debugSession";
import { DebugOptions, FsUAE, WinUAE } from "../src/emulator";

class TestSession extends UAEDebugSession {
  public events: string[] = [];

  public sendEvent(event: DebugProtocol.Event) {
    this.events.push(event.event);
  }

  public launch(args: Partial<LaunchRequestArguments>) {
    return new Promise<DebugProtocol.Response>((resolve) => {
      this.sendResponse = resolve;
      this.launchRequest(
        { success: true } as DebugProtocol.LaunchResponse,
        args as LaunchRequestArguments
      );
    });
  }
}

describe("launch", () => {
  /** Uses Node.js as an emulator that stops at once */
  const launch = async (script: string) => {
    const session = new TestSession();
    const response = await session.launch({
      program: __filename,
      emulatorType: "winuae6",
      emulatorBin: process.execPath,
      emulatorArgs: ["-e", script, "--"],
    });
    return { session, response };
  };

  it("explains why the emulator stopped", async () => {
    const { session, response } = await launch(
      "console.error('libOpenGL.so.0: cannot open shared object file'); process.exitCode = 127"
    );
    expect(response.success).toBe(false);
    expect(response.message).toBe(
      "The emulator stopped during the launch, exit code 127: libOpenGL.so.0: cannot open shared object file"
    );
    expect(session.events.filter((e) => e === "terminated")).toHaveLength(1);
  });

  it("gives the exit code when there is no message", async () => {
    const { response } = await launch("process.exitCode = 3");
    expect(response.message).toBe(
      "The emulator stopped during the launch, exit code 3"
    );
  });
});

describe("launch from a floppy", () => {
  const fails = async (args: Partial<LaunchRequestArguments>) => {
    const response = await new TestSession().launch({
      program: __filename,
      emulatorType: "winuae",
      ...args,
    });
    expect(response.success).toBe(false);
    return response.message;
  };

  it("reads the addresses of the segments", () => {
    expect(parseSegments([0x40000, "0x50000", "$C00000"])).toEqual([
      0x40000, 0x50000, 0xc00000,
    ]);
    for (const value of ["40000", "0x40001", "", -2, NaN]) {
      expect(() => parseSegments([value])).toThrow("Invalid segment address");
    }
    expect(() => parseSegments([])).toThrow("the address of each hunk");
  });

  it("explains the invalid configurations", async () => {
    expect(await fails({ floppy: __filename })).toMatch("segments is needed");
    expect(await fails({ entryPoint: "0x40000" })).toMatch("needs a floppy");
    const floppy = { floppy: __filename, program: undefined };
    expect(await fails({ ...floppy, entryPoint: "40000" })).toMatch(
      "Invalid entryPoint '40000'"
    );
    const segments = ["0x40000"];
    expect(await fails({ floppy: "missing.adf", segments })).toBe(
      "Floppy image not found: 'missing.adf'"
    );
    expect(await fails({ segments, mappings: "map.txt" })).toMatch(
      "segments needs a program"
    );
  });

  class TestWinUAE extends WinUAE {
    public args = (o: DebugOptions) => [
      ...this.debugArgs(o),
      ...this.runArgs(o),
    ];
  }
  class TestFsUAE extends FsUAE {
    public args = (o: DebugOptions) => [
      ...this.debugArgs(o),
      ...this.runArgs(o),
    ];
  }

  it("makes the emulators wait at the reset", () => {
    const opts = { args: [], serverPort: 2345, floppy: "/disk.adf" };
    expect(new TestWinUAE().args(opts)).toEqual([
      "-s",
      "debugging_features=gdbserver",
      "-s",
      "debugging_trigger=",
      "-s",
      "floppy0=/disk.adf",
    ]);
    expect(new TestFsUAE().args(opts)).toEqual([
      "--remote_debugger=60",
      "--remote_debugger_port=2345",
      "--floppy_drive_0=/disk.adf",
    ]);
  });

  it("still waits for a program of AmigaDOS", () => {
    const opts = {
      args: [],
      serverPort: 2345,
      remoteProgram: "SYS:game",
      mountDir: "/dh0",
    };
    expect(new TestWinUAE().args(opts)).toEqual([
      "-s",
      "debugging_features=gdbserver",
      "-s",
      "debugging_trigger=SYS:game",
      "-s",
      "filesystem=rw,dh0:/dh0",
    ]);
    expect(new TestFsUAE().args(opts)).toEqual([
      "--remote_debugger=60",
      "--remote_debugger_port=2345",
      "--remote_debugger_trigger=SYS:game",
      "--hard_drive_0=/dh0",
    ]);
  });
});
