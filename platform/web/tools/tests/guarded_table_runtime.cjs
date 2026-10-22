'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [mainPath, enginePath, guardedPath] = process.argv.slice(2);
const memory = new WebAssembly.Memory({initial: 4});
const bytes = new Uint8Array(memory.buffer);
const bitmap = 4096;
const registrations = [];
let table;
let active = false;
let fills = 0;
const env = {
  memory,
  increment: value => value + 1,
  __breaka_lazy_register(base, count, slot) {
    registrations.push({base, count, slot, early: []});
    return active ? bitmap : 0;
  },
  __breaka_lazy_fill(index) {
    const range = registrations.find(value => index >= value.base && index < value.base + value.count);
    if (!range || !index) return;
    table.get(range.slot)(index, 0);
    range.early.push(index);
    if (active) bytes[bitmap + (index >>> 3)] |= 1 << (index & 7);
    ++fills;
  },
};
const load = (path, imports) => new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(path)), {env: imports});
const main = load(mainPath, env);
table = main.exports.table;
table.grow(60);
const engine = load(enginePath, {...env, __indirect_function_table: table, __table_base: 8});
// Normal fixture setup makes the original start function's store observable.
new Int32Array(memory.buffer)[16] = 99;
const guarded = load(guardedPath, {...env, __indirect_function_table: table, __table_base: 20});
assert.equal(new Int32Array(memory.buffer)[16], 12, 'original start executes with relocated direct calls');
assert.equal(registrations.length, 2, 'guarded eager module adds no registry/range/thunk');
assert.equal(table.length, 64, 'guarded eager module grows no table');
assert.equal(table.get(20), guarded.exports.target);
assert.equal(table.get(21), guarded.exports.alias);
assert.equal(table.get(22), guarded.exports.second);
assert.equal(table.get(23), table.get(24), 'unexported duplicate eager entries retain identity');
assert.equal(table.get(25), null, 'no extra eager bootstrap slot');
assert.equal(guarded.exports.reference.value, guarded.exports.target, 'ref.func relocation');
assert.equal(guarded.exports.direct(3), 10, 'ordinary direct-call relocation');
assert.equal(table.get(8), null);
assert.equal(guarded.exports.indirect(1, 8), 8, 'eager-side guard fills a cold lazy-engine target');
assert.equal(table.get(8), engine.exports.target);
assert.equal(fills, 1);
assert.equal(guarded.exports.indirect(2, 8), 9);
assert.equal(fills, 1, 'already populated slot avoids fill');
assert.equal(table.get(10), null);
assert.equal(guarded.exports.tail(4, 10), 5, 'tail indirect guard fills the owning module');
assert.equal(fills, 2);
active = true;
for (const range of registrations) {
  table.get(range.slot)(-1, bitmap);
  for (const index of range.early) bytes[bitmap + (index >>> 3)] |= 1 << (index & 7);
}
assert.equal(guarded.exports.indirect(3, 11), 16, 'guard remains valid after bitmap activation');
assert.equal(table.get(12), null);
assert.equal(guarded.exports.tail(4, 12), 17);
assert.equal(table.get(11), table.get(12), 'lazy duplicate function identity survives eager caller');
assert.equal(fills, 4);
assert.throws(() => guarded.exports.indirect(0, 0), WebAssembly.RuntimeError);
assert.throws(() => guarded.exports.indirect(0, -1), WebAssembly.RuntimeError);
assert.throws(() => guarded.exports.indirect(0, 100), WebAssembly.RuntimeError);
table.grow(131073 - table.length);
table.set(131072, main.exports.target); // ordinary appended eager callback
assert.equal(guarded.exports.indirect(5, 131072), 16);
assert.equal(table.get(0), null);
console.log(JSON.stringify({ok: true, fills, registrations: registrations.length, guardedActiveCount: 5, tail: true, bounds: true}));
