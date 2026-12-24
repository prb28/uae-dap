// Builds boot.bin, game.bin (written on the disk) and game (same program, with its symbols and lines):
// node build.js <folder of vasmm68k_mot_wasm.js and vlink_wasm.js>
const { execFileSync } = require("child_process");
const { readFileSync, writeFileSync, unlinkSync } = require("fs");
const { join, resolve } = require("path");

const tools = resolve(process.argv[2]);
const run = (name, args) =>
  execFileSync(
    process.execPath,
    [join(tools, `${name}_wasm.js`), ...args.split(" ")],
    { cwd: __dirname, stdio: "inherit" }
  );

run("vasmm68k_mot", "-m68000 -Fbin -quiet -o boot.bin boot.s");
run("vasmm68k_mot", "-m68000 -Fhunk -linedebug -quiet -o game.o game.s");
run("vlink", "-bamigahunk -Bstatic -o game game.o");
run("vlink", "-brawbin1 -Ttext 0x40000 -M -o game.bin game.o");
unlinkSync(join(__dirname, "game.o"));

// vasm writes the absolute path of the source: replace it with a relative one
const program = join(__dirname, "game");
const data = readFileSync(program);
for (const source of [
  join(__dirname, "game.s"),
  __dirname + "/game.s",
]) {
  for (let i; (i = data.indexOf(source)) >= 0; ) {
    data.fill(0, i, i + source.length);
    data.write("game.s", i);
  }
}
writeFileSync(program, data);
