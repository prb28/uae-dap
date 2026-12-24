import { AddressInfo, createServer, Server, Socket } from "net";
import { GdbClient, HaltEvent } from "../src/gdbClient";
import { Threads } from "../src/hardware";

const hex = (n: number) => n.toString(16).padStart(8, "0");

/** GDB server of the bundled emulators */
class FakeEmulator {
  public pc = 0x1000;
  public stackPointer = 0x8000;
  public breakpoints: string[] = [];
  public resumed: string[] = [];
  public server: Server;
  private socket?: Socket;
  private memory = new Map<number, string>([
    [0x1000, "6102"], // bsr.s
    [0x1002, "4e71"],
  ]);

  constructor() {
    this.server = createServer((socket) => {
      this.socket = socket;
      socket.on("data", (data) => {
        // As the emulators, only handles the first packet of a read
        const packet = data.toString().match(/\$([^#]*)#../);
        if (packet) {
          this.handle(packet[1]);
        }
      });
    });
  }

  public stop(pc: number, stackPointer = this.stackPointer) {
    this.pc = pc;
    this.stackPointer = stackPointer;
    this.reply("T05swbreak:;");
  }

  public reply(text: string) {
    this.socket?.write(`$${text}#00`);
  }

  private handle(text: string) {
    if (text.startsWith("vCont;t")) {
      this.reply("S05");
    } else if (text.startsWith("vCont")) {
      this.resumed.push(text);
    } else if (/^z0,/i.test(text)) {
      this.breakpoints.push(text);
      this.reply("OK");
    } else if (text.startsWith("m")) {
      this.reply(this.memory.get(parseInt(text.substring(1), 16)) ?? "0000");
    } else if (text === "p11") {
      this.reply(hex(this.pc));
    } else if (text === "pf") {
      this.reply(hex(this.stackPointer));
    } else {
      this.reply("OK");
    }
  }
}

describe("GdbClient", () => {
  let emulator: FakeEmulator;
  let client: GdbClient;
  let stops: HaltEvent[];

  beforeEach(async () => {
    emulator = new FakeEmulator();
    await new Promise<void>((resolve) =>
      emulator.server.listen(0, "127.0.0.1", resolve)
    );
    client = new GdbClient();
    stops = [];
    client.on("stop", (e) => stops.push(e));
    const { port } = emulator.server.address() as AddressInfo;
    await client.connect("127.0.0.1", port);
  });

  afterEach(async () => {
    client.destroy();
    await new Promise((resolve) => emulator.server.close(resolve));
  });

  async function resumed(count: number) {
    while (emulator.resumed.length < count) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("steps over a call with a breakpoint after it", async () => {
    const step = client.stepOver(Threads.CPU, 0x1000);
    await resumed(1);
    emulator.stop(0x1002);
    await step;
    expect(emulator.resumed).toEqual(["vCont;c:1"]);
    expect(emulator.breakpoints).toEqual(["Z0,1002", "z0,1002"]);
    expect(stops).toEqual([]);
  });

  it("does not stop at the return of a recursive call", async () => {
    const step = client.stepOver(Threads.CPU, 0x1000);
    await resumed(1);
    emulator.stop(0x1002, 0x7ff0);
    await resumed(2);
    emulator.stop(0x1002, 0x8000);
    await step;
    expect(emulator.resumed).toHaveLength(2);
  });

  it("keeps a breakpoint of the user after the call", async () => {
    await client.setBreakpoint(0x1002);
    const step = client.stepOver(Threads.CPU, 0x1000);
    await resumed(1);
    emulator.stop(0x1002);
    await step;
    expect(emulator.breakpoints).toEqual(["Z0,1002"]);
  });

  it("steps over the other instructions with a range", async () => {
    const step = client.stepOver(Threads.CPU, 0x1002);
    await resumed(1);
    emulator.stop(0x1004);
    await step;
    expect(emulator.resumed).toEqual(["vCont;r1002,1002:1"]);
    expect(emulator.breakpoints).toEqual([]);
  });

  it("can be paused during a step", async () => {
    const step = client.stepOver(Threads.CPU, 0x1000);
    await resumed(1);
    emulator.pc = 0x2000;
    await client.pause(Threads.CPU);
    await step;
    expect(emulator.breakpoints).toEqual(["Z0,1002", "z0,1002"]);
    expect(stops).toEqual([]);
  });

  it("knows when an exception interrupts a step", async () => {
    for (const reply of ["S04", "S05"]) {
      const step = client.stepOver(Threads.CPU, 0x1000);
      await resumed(1);
      emulator.pc = 0x2000;
      emulator.reply(reply);
      await step;
      expect(client.isStoppedByException()).toBe(true);
      emulator.resumed = [];
    }
    const step = client.stepIn(Threads.CPU);
    await resumed(1);
    emulator.reply("S05");
    await step;
    expect(client.isStoppedByException()).toBe(false);
  });

  it("does not lose a request sent just after a command without reply", async () => {
    for (const resume of ["stepIn", "continueExecution"] as const) {
      emulator.resumed = [];
      const step = client[resume](Threads.CPU);
      const read = client.readMemory(0x1000, 2);
      await resumed(1);
      if (resume === "stepIn") {
        emulator.stop(0x1004);
      }
      expect(await read).toBe("6102");
      await step;
    }
  });

  it("answers the other requests during a step", async () => {
    const step = client.stepIn(Threads.CPU);
    await resumed(1);
    expect(await client.readMemory(0x1000, 2)).toBe("6102");
    emulator.stop(0x1004);
    await step;
  });
});
