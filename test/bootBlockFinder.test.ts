import { BootBlockFinder } from "../src/bootBlockFinder";
import { GdbClient, HaltEvent } from "../src/gdbClient";

describe("BootBlockFinder", () => {
  const BASE = 0x1000;
  const VECTOR = BASE - 456;
  const DO_IO = 0xfc0718;
  const REQUEST = 0x3000;
  const BUFFER = 0x1558;

  let memory: Buffer;
  let breakpoints: Set<string>;
  let finder: BootBlockFinder;

  beforeEach(async () => {
    memory = Buffer.alloc(0x4000);
    breakpoints = new Set();
    const key = (address: number, type = 0, size?: number) =>
      [type, address.toString(16), size].join();
    finder = new BootBlockFinder({
      setBreakpoint: async (...args: [number, number?, number?]) =>
        void breakpoints.add(key(...args)),
      removeBreakpoint: async (...args: [number, number?, number?]) => {
        expect(breakpoints.delete(key(...args))).toBe(true);
      },
      readMemory: async (address: number, size: number) =>
        memory.toString("hex", address, address + size),
      getRegister: async () => REQUEST,
    } as unknown as GdbClient);
    await finder.start();
  });

  const written = (watchAddress: number) =>
    finder.handleStop(0xfc0000, { watchAddress } as HaltEvent);
  const reached = (pc: number) => finder.handleStop(pc, {} as HaltEvent);

  function setRequest(command: number, length: number, offset: number) {
    memory.writeUInt16BE(command, REQUEST + 28);
    memory.writeUInt32BE(length, REQUEST + 36);
    memory.writeUInt32BE(BUFFER, REQUEST + 40);
    memory.writeUInt32BE(offset, REQUEST + 44);
  }

  it("finds the boot block when the jump is written in two times", async () => {
    // Test of the memory
    memory.writeUInt32BE(0xffffffff, 4);
    expect(await written(4)).toBe("internal");
    memory.writeUInt32BE(BASE, 4);
    expect(await written(6)).toBe("internal");
    // Kickstart 1.x: the address, then the opcode
    memory.writeUInt32BE(DO_IO, VECTOR + 2);
    expect(await written(VECTOR + 2)).toBe("internal");
    expect(await reached(DO_IO)).toBeUndefined();
    memory.writeUInt16BE(0x4ef9, VECTOR);
    expect(await written(VECTOR)).toBe("internal");

    // Other requests: disk change, other sector
    setRequest(14, 0, 0);
    expect(await reached(DO_IO)).toBe("internal");
    setRequest(2, 1024, 512);
    expect(await reached(DO_IO)).toBe("internal");
    expect(await reached(BUFFER + 12)).toBeUndefined();

    setRequest(2, 1024, 0);
    expect(await reached(DO_IO)).toBe("internal");
    expect(await reached(BUFFER + 12)).toBe("entry");
    expect(breakpoints.size).toBe(0);
  });

  it("ignores the stops of the user", async () => {
    expect(await reached(0x2000)).toBeUndefined();
    expect(await written(0x2000)).toBeUndefined();
  });
});
