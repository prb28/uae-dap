/**
 * Size of a call instruction from its first word, undefined for the other instructions
 */
export function callSize(opcode: number): number | undefined {
  // BSR
  if (opcode >> 8 === 0x61) {
    const displacement = opcode & 0xff;
    if (displacement === 0) return 4;
    if (displacement === 0xff) return 6;
    return displacement & 1 ? undefined : 2;
  }
  // JSR
  if (opcode >> 6 === 0x4e80 >> 6) {
    const mode = (opcode >> 3) & 7;
    const register = opcode & 7;
    if (mode === 2) return 2; // (An)
    if (mode === 5 || mode === 6) return 4; // d16(An), d8(An,Xn)
    if (mode === 7 && register === 1) return 6; // xxx.L
    if (mode === 7 && register <= 3) return 4; // xxx.W, d16(PC), d8(PC,Xn)
  }
  return undefined;
}
