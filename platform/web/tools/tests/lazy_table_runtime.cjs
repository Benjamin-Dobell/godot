'use strict';
// A small host that checks the transform independently of the Emscripten loader.
// Production loader/worker/TLS behavior has separate real-emcc integration tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [mainPath, sidePath] = process.argv.slice(2);
const bits = 131072;
const memory = new WebAssembly.Memory({ initial: 4 });
const bytes = new Uint8Array(memory.buffer);
const bitmap = 4096;
const registrations = [];
let table;
let active = false;
let fills = 0;
const env = {
  memory,
  increment: n => n + 1,
  __breaka_lazy_register(base, count, slot) {
    assert.ok(base >= 0 && count >= 0 && base + count < bits);
    const entry = { base, count, slot, early: [] };
    registrations.push(entry);
    return active ? bitmap : 0;
  },
  __breaka_lazy_fill(index) {
    const entry = registrations.find(e => index >= e.base && index < e.base + e.count);
    if (!entry || index === 0) return;
    table.get(entry.slot)(index, 0);
    entry.early.push(index);
    if (active) bytes[bitmap + (index >>> 3)] |= 1 << (index & 7);
    ++fills;
  },
};
const main = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(mainPath)), { env });
table = main.exports.table;
assert.equal(table.length, 4);
assert.equal(table.get(0), null);
assert.equal(new Int32Array(memory.buffer)[17], 15, 'relocated old main start');
assert.equal(main.exports.indirect(3, 1), 14);
assert.equal(registrations.length, 1);
assert.deepEqual(registrations[0], { base: 0, count: 0, slot: 3, early: [] });
table.grow(60);
const side = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(sidePath)), {
  env: { ...env, __indirect_function_table: table, __table_base: 8 },
});
assert.equal(new Int32Array(memory.buffer)[16], 12, 'relocated old side start/direct call');
assert.equal(side.exports.direct(10), 17);
assert.equal(side.exports.reference.value, side.exports.target, 'ref.func relocation');
assert.equal(side.exports.target, side.exports.alias, 'aliased exports retain one function identity');
assert.equal(table.get(8), null);
assert.equal(table.get(9), null);
assert.equal(table.get(10), null);
assert.equal(table.get(11), null);
assert.equal(table.get(12), null);
assert.equal(typeof table.get(13), 'function', 'only bootstrap thunk eagerly populated');
assert.equal(side.exports.indirect(2, 9), 9, 'zero-bitmap bootstrap fills');
assert.equal(table.get(9), side.exports.target);
assert.equal(fills, 1);
assert.equal(side.exports.tail(5, 10), 6, 'tail-call guard fills cross-import target');
assert.equal(fills, 2);
assert.equal(main.exports.indirect(1, 9), 8, 'main can call an engine/extension lazy slot');
// Activation installs the same per-thread bitmap into main and every side instance.
active = true;
for (const entry of registrations) {
  table.get(entry.slot)(-1, bitmap);
  for (const index of entry.early) bytes[bitmap + (index >>> 3)] |= 1 << (index & 7);
}
assert.equal(side.exports.indirect(8, 8), 15, 'bitmap slow path fills previously untouched slot');
assert.equal(fills, 3);
for (let i = 0; i < 3; ++i) assert.equal(side.exports.indirect(8, 8), 15);
assert.equal(fills, 3, 'bitmap fast path does not dispatch twice');
assert.equal(table.get(8), table.get(9), 'ICF duplicate entries refer to identical function');
assert.equal(side.exports.tail(6, 9), 13);
assert.equal(main.exports.indirect(6, 9), 13);
assert.equal(side.exports.indirect(1, 11), 14, 'nonexported duplicate first observed at earlier position');
const hidden = table.get(11);
assert.equal(table.get(12), null, 'canonical duplicate stays cold until called');
assert.equal(side.exports.indirect(2, 12), 15);
assert.equal(table.get(12), hidden, 'nonexported duplicate shares raw Wasm function identity');
assert.equal(fills, 5);
assert.throws(() => side.exports.indirect(0, 0), WebAssembly.RuntimeError);
assert.throws(() => side.exports.indirect(0, -1), WebAssembly.RuntimeError);
// Indices beyond bitmap capacity are eager addFunction slots, never aliased bits.
table.grow(bits + 1 - table.length);
table.set(bits, main.exports.target);
assert.equal(side.exports.indirect(5, bits), 16);
assert.equal(table.get(0), null);
console.log(JSON.stringify({ ok: true, fills, registrations: registrations.length, tailCall: true, identity: true, bitmapBounds: true }));
