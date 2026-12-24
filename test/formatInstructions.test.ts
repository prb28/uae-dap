import { formatInstructions } from "../src/disassembly/disassemblyManager";

describe("formatInstructions", () => {
  it("shows the bytes in a column", () => {
    const text = formatInstructions([
      {
        address: "0x00040010",
        instructionBytes: "61 30",
        instruction: "bsr.b     $40042",
      },
      {
        address: "0x00040012",
        instructionBytes: "4e b9 00 04 00 00",
        instruction: "jsr       $40000.l",
      },
      { address: "-1", instruction: "-------" },
    ]);
    expect(text.split("\n")).toEqual([
      "0x00040010: 61 30              bsr.b     $40042",
      "0x00040012: 4e b9 00 04 00 00  jsr       $40000.l",
      "-1:                    -------",
    ]);
  });

  it("has no empty column without bytes", () => {
    expect(
      formatInstructions([{ address: "0x00000000", instruction: "nop" }])
    ).toBe("0x00000000: nop");
  });
});
