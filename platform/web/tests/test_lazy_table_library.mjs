// Focused library tests. Real compiled module/pthread coverage is in the separate
// lazy_table_fixture harness; this exercises cold-map and recycling edge cases.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const path = new URL('../js/libs/library_godot_lazy_table.js', import.meta.url);
const source = readFileSync(path, 'utf8');

function preprocess(sourceText, defines) {
	const stack = [];
	let active = true;
	return sourceText.split('\n').filter((line) => {
		const condition = line.match(/^#if (.+)$/);
		if (condition) {
			const expr = condition[1].replace(/\b[A-Z][A-Z0-9_]*\b/g, (name) => String(defines[name] || 0));
			const matches = Boolean(vm.runInNewContext(expr));
			stack.push({ parent: active, matches });
			active = active && matches;
			return false;
		}
		if (line === '#else') {
			const frame = stack.at(-1);
			active = frame.parent && !frame.matches;
			return false;
		}
		if (line.startsWith('#endif')) {
			active = stack.pop().parent;
			return false;
		}
		if (line.startsWith('#error')) {
			assert.equal(active, false, line);
			return false;
		}
		return active;
	}).join('\n');
}

class FakeModule {
	constructor(sections) { this.sections = sections; }
	static customSections(module) { return module.sections; }
}

function fixture(shrink = 0, options = {}) {
	const entries = Array(12).fill(null);
	const reads = [];
	const fills = [];
	const setters = [];
	const tlsEvents = [];
	const library = {};
	const memory = new Uint8Array(40000);
	const context = vm.createContext({
		Uint8Array, WeakMap, Set, Number, Object, Array, JSON, Error, TypeError, RangeError,
		Module: {}, HEAPU8: memory, PThread: { tlsInitFunctions: [] }, runtimeInitialized: false,
		LibraryManager: { library: {
			$dynCall: (_sig, ptr, args) => entries[ptr](...args),
			$dynCall__deps: [],
			$registerTLSInit: (init) => {
				const wrapper = () => { init(); tlsEvents.push('relocate'); };
				context.PThread.tlsInitFunctions.push(wrapper);
				if (context.runtimeInitialized) wrapper();
			},
			$registerTLSInit__deps: [],
		} },
		addToLibrary: (value) => Object.assign(library, value),
		UTF8ArrayToString: (bytes, offset = 0, length = bytes.length) => new TextDecoder().decode(bytes.subarray(offset, offset + length)),
		WebAssembly: { Module: FakeModule },
		wasmTable: {
			get length() { return entries.length; },
			get: (index) => {
				reads.push(index);
				if (index < 0 || index >= entries.length) throw new RangeError('table index out of bounds');
				return entries[index];
			},
			grow: (count) => { const index = entries.length; entries.push(...Array(count).fill(null)); return index; },
		},
		wasmExports: {
			__breaka_lazy_allocate_bitmap: () => { tlsEvents.push('allocate'); return 1000; },
			__breaka_lazy_bitmap_bits: () => 131072,
		},
		wasmTableMirror: [], freeTableIndexes: [], functionsInTableMap: undefined,
		assert: (condition, message) => assert.ok(condition, message),
		abort: (message) => { throw new Error(message); },
		setWasmTableEntry: (index, func) => {
			entries[index] = func;
			context.wasmTableMirror[index] = func;
		},
		convertJsFunctionToWasm: (func) => func,
	});
	// The checked-in loader is exercised by the real-emcc integration harness.
	// No source/output patching is used by production builds.
	const helperSource = source.slice(0, source.indexOf('  $loadWebAssemblyModule__docs:')) + '\n});';
	vm.runInContext(preprocess(helperSource, { PTHREADS: 1, ASSERTIONS: 2, SHRINK_LEVEL: shrink }), context);
	for (const [name, value] of Object.entries(library)) {
		if (name.startsWith('$') && !name.includes('__')) context[name.slice(1)] = value;
	}
	vm.runInContext(preprocess(library.$BreakaLazyTable__postset, { PTHREADS: 1 }), context);
	const state = context.BreakaLazyTable;
	const first = (x) => x + 10;
	const internal = (x) => x + 20;
	const functions = [first, first, internal];
	entries[1] = (x) => x + 1;
	entries[7] = (index, bitmap) => {
		if (index === -1) setters.push(bitmap);
		else { entries[index] = functions[index - 4]; fills.push(index); }
	};
	const metadata = { version: options.metadataVersion ?? 1, role: 'side', bitmapBits: 131072, count: 3, fillSlot: 3, aliases: [0, 1],
		exports: options.internalAliases ? {} : { first: 1, alias: 1 } };
	const module = new FakeModule([new TextEncoder().encode(JSON.stringify(metadata)).buffer]);
	const prepared = state.prepareModule(module, 4, 4);
	state.register(4, 3, 7);
	if (!options.deferExports) state.registerModule({ first, alias: first }, 4, prepared);
	return { context, state, entries, reads, fills, setters, first, internal, tlsEvents, module, prepared };
}

for (const shrink of [0, 2]) {
	const f = fixture(shrink);
	const c = f.context;
	assert.equal(c.getFunctionAddress(f.first), 5, 'canonical address uses segment metadata, including aliases');
	assert.equal(c.addFunction(f.first), 5);
	assert.deepEqual(f.fills, [], 'metadata and address resolution never fill');
	assert.equal(f.entries.length, 12);
	assert.equal(c.getWasmTableEntry(6), f.internal);
	assert.equal(c.functionsInTableMap, undefined, 'observing a lazy function does not trigger a table scan');
	assert.equal(c.addFunction(f.internal), 6, 'observed lazy identity survives first map initialization');
	assert.equal(c.getFunctionAddress(() => 0), 0);
	assert.ok(!f.reads.includes(4) && !f.reads.includes(5), 'map creation skips unfilled lazy entries');
	assert.equal(c.getWasmTableEntry(4), f.first);
	assert.equal(c.addFunction(f.first), 5, 'observing an alias never overwrites the canonical address');
	assert.equal(c.dynCall('ii', 5, [2]), 12);
	assert.deepEqual(f.fills, [6, 4, 5]);
	c.removeFunction(4);
	c.removeFunction(7);
	assert.equal(f.entries[4], f.first);
	assert.equal(typeof f.entries[7], 'function');
	assert.equal(c.freeTableIndexes.length, 0);
	c.freeTableIndexes.push(4, 7);
	const callback = (x) => x;
	const index = c.addFunction(callback);
	assert.equal(index, 12, 'corrupt free list cannot reuse lazy or fill-thunk slots');
	c.getWasmTableEntry(index);
	c.removeFunction(index);
	const replacement = (x) => x * 2;
	assert.equal(c.addFunction(replacement), index);
	assert.notEqual(c.addFunction(callback), index, 'recycled eager slot cannot retain observed old identity');
	f.state.activateBitmap();
	assert.equal(f.state.bitmap, 1000);
	assert.deepEqual(f.setters, [1000]);
	assert.equal(c.HEAPU8[1000] & 0x70, 0x70, 'bootstrap fills transfer to bitmap');
	f.state.activateBitmap();
	assert.deepEqual(f.setters, [1000], 'worker reuse retains original allocation and setters');
	const before = f.fills.length;
	c.getWasmTableEntry(5);
	assert.equal(f.fills.length, before);
	assert.equal(c.getWasmTableEntry(0), null, 'null function pointer remains null');
	assert.equal(c.Module.breakaLazyTableStats().ranges[0].filled, 3);
	assert.throws(() => f.state.register(6, 2, 8), /overlapping/);
	assert.throws(() => f.state.register(131071, 1, 131072), /invalid/);
}

const compilerAbi = fixture(2, { metadataVersion: 2 });
assert.equal(compilerAbi.context.addFunction(compilerAbi.first), 5);
assert.deepEqual(compilerAbi.fills, [], 'compiler ABI address lookup stays nonfilling');
assert.equal(compilerAbi.context.getWasmTableEntry(4), compilerAbi.first);
compilerAbi.state.activateBitmap();
assert.equal(compilerAbi.context.getWasmTableEntry(4), compilerAbi.first);
assert.deepEqual(compilerAbi.fills, [4], 'compiler ABI preserves cold fill and warm reuse');

const internalAliases = fixture(0, { internalAliases: true, deferExports: true });
assert.equal(internalAliases.context.getWasmTableEntry(4), internalAliases.first);
assert.equal(internalAliases.context.addFunction(internalAliases.first), 5,
	'non-exported alias observed during original start uses baseline last position');
assert.equal(internalAliases.entries[5], null, 'canonicalizing internal aliases never fills the last slot');
assert.equal(internalAliases.context.getWasmTableEntry(5), internalAliases.first);
assert.equal(internalAliases.context.addFunction(internalAliases.first), 5,
	'observing another internal alias cannot change the canonical address');
assert.equal(internalAliases.context.functionsInTableMap, undefined, 'pre-map internal aliases stay canonical');
internalAliases.state.registerModule({}, 4, internalAliases.prepared);
assert.equal(internalAliases.context.getFunctionAddress(() => 0), 0);
assert.equal(internalAliases.context.addFunction(internalAliases.first), 5, 'map initialization preserves normalized internal alias');

const rawMetadataFixture = fixture();
const rawMetadata = { version: 1, role: 'side', bitmapBits: 131072, count: 3, fillSlot: 3, aliases: [0, 1], exports: {} };
const leb = (value) => {
	const bytes = [];
	do { const next = value & 127; value >>>= 7; bytes.push(next | (value ? 128 : 0)); } while (value);
	return bytes;
};
const sectionName = new TextEncoder().encode('breaka.lazy-table');
const payload = [...leb(sectionName.length), ...sectionName, ...new TextEncoder().encode(JSON.stringify(rawMetadata))];
const rawBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, ...leb(payload.length), ...payload]);
assert.equal(JSON.stringify(rawMetadataFixture.state.metadataFor(rawBytes)), JSON.stringify(rawMetadata), 'raw byte custom sections parse without wasm compilation');
assert.throws(() => rawMetadataFixture.state.metadataFor(rawBytes.subarray(0, rawBytes.length - 1)), /truncated/);
assert.throws(() => rawMetadataFixture.state.metadataFor(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 255, 255, 255, 255, 31])), /overflowing/);
const chained = { ...rawMetadata, aliases: [0, 1, 1, 2] };
assert.throws(() => rawMetadataFixture.state.prepareModule(new FakeModule([new TextEncoder().encode(JSON.stringify(chained)).buffer]), 20, 4), /last occurrence/);

const malformed = fixture();
const badMetadata = { version: 1, role: 'side', bitmapBits: 131072, count: 3, fillSlot: 3, aliases: [0, 1], exports: { first: 3 } };
const badModule = new FakeModule([new TextEncoder().encode(JSON.stringify(badMetadata)).buffer]);
assert.throws(() => malformed.state.registerModule({ first: malformed.first }, 4, malformed.state.metadataFor(badModule)), /export address/);
assert.throws(() => malformed.state.prepareModule(new FakeModule([badModule.sections[0], badModule.sections[0]]), 4, 4), /duplicate/);
malformed.state.register(20, 0, 20);
malformed.entries[20] = () => {};
malformed.context.removeFunction(20);
assert.equal(typeof malformed.entries[20], 'function', 'zero-count main setter slot remains reserved');

const tls = fixture();
tls.context.registerTLSInit(() => tls.tlsEvents.push('native-tls'), tls.context.wasmExports, {});
assert.deepEqual(tls.tlsEvents, [], 'registering before runtime initialization executes no C code');
tls.context.PThread.tlsInitFunctions[0]();
assert.deepEqual(tls.tlsEvents, ['native-tls', 'relocate', 'allocate'], 'bitmap allocation follows full upstream TLS relocation');
tls.context.PThread.tlsInitFunctions[0]();
assert.deepEqual(tls.tlsEvents, ['native-tls', 'relocate', 'allocate', 'native-tls', 'relocate']);
const liveTls = fixture();
liveTls.context.runtimeInitialized = true;
liveTls.context.registerTLSInit(() => liveTls.tlsEvents.push('native-tls'), liveTls.context.wasmExports, {});
assert.deepEqual(liveTls.tlsEvents, ['native-tls', 'relocate', 'allocate'], 'already-running main also allocates only after relocation');

const a = fixture();
const b = fixture();
a.context.getWasmTableEntry(4);
assert.equal(b.entries[4], null, 'separate instances fill their own table');
assert.equal(b.state.bootstrapFilled.size, 0);
for (const activate of [false, true]) {
	for (const outOfBounds of [false, true]) {
		const invalid = fixture();
		if (activate) invalid.state.activateBitmap();
		const futureIndex = outOfBounds ? invalid.entries.length : 8;
		if (outOfBounds) {
			assert.throws(() => invalid.context.getWasmTableEntry(futureIndex), RangeError);
		} else {
			assert.equal(invalid.context.getWasmTableEntry(futureIndex), null);
		}
		const bit = activate
			? (invalid.context.HEAPU8[invalid.state.bitmap + (futureIndex >>> 3)] & (1 << (futureIndex & 7))) !== 0
			: invalid.state.bootstrapFilled.has(futureIndex);
		assert.equal(bit, false, 'out-of-bounds or null lookup must not premark a future lazy-module slot');
		const futureFunction = (value) => value + 100;
		if (outOfBounds) invalid.entries.push(null, null, null, null);
		invalid.entries[futureIndex + 3] = (index, bitmap) => {
			if (index >= 0) invalid.entries[index] = futureFunction;
		};
		const futureMetadata = { version: 1, role: 'side', bitmapBits: 131072, count: 3, fillSlot: 3, aliases: [], exports: {} };
		invalid.state.prepareModule(new FakeModule([new TextEncoder().encode(JSON.stringify(futureMetadata)).buffer]), futureIndex, 4);
		invalid.state.register(futureIndex, 3, futureIndex + 3);
		assert.equal(invalid.context.getWasmTableEntry(futureIndex), futureFunction,
			'later side-module registration must fill the formerly absent slot');
	}
}
console.log('lazy-table JS library: canonical addresses, nonfilling scans, bootstrap bitmap, mirrors, dynCall, recycling and realm isolation passed');
