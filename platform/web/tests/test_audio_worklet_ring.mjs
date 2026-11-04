// Node VM regression fixture for the hand-off of the audio processor's shared buffers from the
// mix thread to the main thread. The libraries run unchanged in two realms (the main thread and
// the mix thread), and the main thread's Worker runs the real message handler of the Emscripten
// that builds the templates, extracted from its `libpthread.js`: set EMSCRIPTEN_ROOT (or EMSDK).
// The proxied call is a synchronous double; audio nodes are doubles. Closure and a real browser
// are qualified separately.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const sourcePath = process.env.GODOT_AUDIO_SOURCE || fileURLToPath(new URL('../js/libs/library_godot_audio.js', import.meta.url));
const source = readFileSync(sourcePath, 'utf8');
// An empty GODOT_AUDIO_THREADS_SOURCE loads none, for sources from before the threads library.
const threadsPath = process.env.GODOT_AUDIO_THREADS_SOURCE ?? fileURLToPath(new URL('../js/libs/library_godot_audio_threads.js', import.meta.url));
const threadsSource = threadsPath === '' ? '' : readFileSync(threadsPath, 'utf8');
const emscriptenRoot = process.env.EMSCRIPTEN_ROOT || (process.env.EMSDK && join(process.env.EMSDK, 'upstream', 'emscripten'));
assert.ok(emscriptenRoot, 'Set EMSCRIPTEN_ROOT (or EMSDK) to the Emscripten the Web templates are built with');
const pthreadPath = join(emscriptenRoot, 'src', 'lib', 'libpthread.js');
const pthreadSource = readFileSync(pthreadPath, 'utf8');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
console.log(JSON.stringify({
	sourcePath, sourceSha256: sha256(source),
	threadsPath, threadsSha256: sha256(threadsSource),
	pthreadPath, pthreadSha256: createHash('sha256').update(pthreadSource).digest('hex'),
}));

const MIX_THREAD = 0x1230;
const IN_SAMPLES = 8;
const OUT_SAMPLES = 16;
const STATE_SAMPLES_OUT = 2; // AudioDriverWorklet's STATE_SAMPLES_OUT index.

// The main thread's `worker.onmessage` from `PThread.loadWasmModuleToWorker`, with its
// `{{{ CMD_* }}}` placeholders replaced by the values defined in the same file.
function emscriptenWorkerHandler() {
	const commands = new Map([...pthreadSource.matchAll(/^const (CMD_[A-Z_]+) = (\d+);$/gm)].map((match) => [match[1], match[2]]));
	const start = pthreadSource.indexOf('      worker.onmessage = (e) => {');
	const end = pthreadSource.indexOf('      worker.onerror = (e) => {', start);
	assert.ok(start >= 0 && end > start, `worker message handler not found in ${pthreadPath}`);
	const lines = pthreadSource.slice(start, end).split('\n').filter((line) => {
		assert.ok(!/^#(else|elif)/.test(line), `handler has a preprocessor alternative: ${line}`);
		return !/^#(if|endif)/.test(line);
	});
	const handler = lines.join('\n').replace(/\{\{\{ (CMD_[A-Z_]+) \}\}\}/g, (_match, name) => {
		assert.ok(commands.has(name), `${name} is not defined in ${pthreadPath}`);
		return commands.get(name);
	});
	assert.ok(!handler.includes('{{{'), 'every placeholder in the handler is replaced');
	return handler;
}

// A Worker as the main thread sees it, with `onmessage` behaving as an event handler attribute.
class WorkerDouble extends EventTarget {
	#onmessage = null;
	get onmessage() {
		return this.#onmessage;
	}
	set onmessage(handler) {
		if (this.#onmessage === null) {
			this.addEventListener('message', (event) => this.#onmessage?.call(this, event));
		}
		this.#onmessage = handler;
	}
	postMessage(message) {
		this.posted ??= [];
		this.posted.push(message);
	}
}

class AudioWorkletNodeDouble {
	constructor(ctx, name, options) {
		this.name = name;
		this.options = options;
		this.connections = [];
		this.messages = [];
		this.port = { postMessage: (message) => this.messages.push(message), onmessage: null };
		ctx.nodes.push(this);
	}
	connect(destination) {
		this.connections.push(destination);
	}
	disconnect() {}
}

function loadLibrary(globals) {
	const context = vm.createContext({
		autoAddDeps() {}, mergeInto() {}, LibraryManager: { library: {} },
		Int32Array, Float32Array, SharedArrayBuffer, Atomics, Math, Promise, Error, console,
		GodotRuntime: {
			error: (...args) => globals.errors.push(args.join(' ')),
			heapSub: (heap, ptr, len) => heap.subarray(ptr / heap.BYTES_PER_ELEMENT, ptr / heap.BYTES_PER_ELEMENT + len),
		},
		GodotConfig: { locate_file: (file) => file },
		...globals,
	});
	vm.runInContext(source, context, { filename: sourcePath });
	vm.runInContext(threadsSource, context, { filename: threadsPath });
	// Emscripten extracts $GodotAudioWorklet's values into its runtime object; copying them onto
	// the source container gives the functions' lexical GodotAudioWorklet the same properties.
	// `library` holds the library functions of both files, by their names before mangling.
	vm.runInContext(`Object.assign(GodotAudioWorklet, GodotAudioWorklet.$GodotAudioWorklet);
		globalThis.library = { ...GodotAudioWorklet, ...(typeof GodotAudioWorkletThreads === 'undefined' ? {} : GodotAudioWorkletThreads) };`, context);
	return context;
}

function fixture() {
	const errors = [];
	const emscriptenErrors = [];
	const worker = new WorkerDouble();
	const destination = { name: 'destination' };
	const ctx = { destination, nodes: [], audioWorklet: { addModule: () => Promise.resolve() } };
	const main = loadLibrary({
		errors,
		GodotAudio: { ctx, driver: null },
		AudioWorkletNode: AudioWorkletNodeDouble,
		PThread: { pthreads: { [MIX_THREAD]: worker } },
		Module: {},
	});
	const install = vm.runInContext(`(function (worker, env) {
		const { PThread, Module, err, dbg, ptrToString, checkMailbox, spawnThread, cleanupThread, callUserCallback,
			markAsFinished, onFinishedLoading, ENVIRONMENT_IS_NODE, _pthread_self } = env;
		${emscriptenWorkerHandler()}
	})`, main);
	install(worker, {
		PThread: main.PThread, Module: main.Module,
		err: (message) => emscriptenErrors.push(message), dbg() {}, ptrToString: String,
		checkMailbox() {}, spawnThread() {}, cleanupThread() {}, callUserCallback: (callback) => callback(),
		markAsFinished() {}, onFinishedLoading() {}, ENVIRONMENT_IS_NODE: false, _pthread_self: () => 0,
	});

	const proxied = [];
	const heap = new Float32Array(64);
	const mix = loadLibrary({
		errors,
		HEAPF32: heap,
		_pthread_self: () => MIX_THREAD,
		// `__proxy: 'sync'`: runs the function on the main thread and waits for its result.
		_godot_audio_worklet_ring_listen: (thread) => {
			proxied.push(thread);
			return main.library.godot_audio_worklet_ring_listen(thread);
		},
		// A thread's postMessage reaches its Worker on the main thread as a later task.
		postMessage: (message) => {
			const data = structuredClone(message);
			setImmediate(() => worker.dispatchEvent(new MessageEvent('message', { data })));
		},
	});
	return { main, mix, worker, ctx, destination, heap, errors, emscriptenErrors, proxied };
}

const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

test('the mix thread\'s buffers start the processor on the main thread', async () => {
	const f = fixture();
	assert.equal(f.main.library.godot_audio_worklet_create(2), 0);
	f.mix.library.godot_audio_worklet_ring_create(IN_SAMPLES, OUT_SAMPLES);
	// Messages of Emscripten's and of other libraries on the same Worker are not the ring.
	f.worker.dispatchEvent(new MessageEvent('message', { data: { '__jsbMessage': true, 'data': null } }));
	await settle();

	assert.deepEqual(f.emscriptenErrors, [], 'Emscripten\'s handler accepts every message from the mix thread');
	assert.deepEqual(f.errors, []);
	assert.deepEqual(f.proxied, [MIX_THREAD], 'the main thread listens on the mix thread\'s own Worker');
	assert.equal(f.ctx.nodes.length, 1);
	const node = f.ctx.nodes[0];
	assert.equal(node.name, 'godot-processor');
	assert.deepEqual(node.connections, [f.destination], 'the processor is connected to the output once');
	const starts = node.messages.filter((message) => message['cmd'] === 'start');
	assert.equal(starts.length, 1, 'the processor is started once');

	const [state, inBuffer, outBuffer] = starts[0]['data'];
	assert.equal(state.length, 4);
	assert.equal(inBuffer.length, IN_SAMPLES);
	assert.equal(outBuffer.length, OUT_SAMPLES);
	for (const view of [state, inBuffer, outBuffer]) {
		assert.equal(Object.prototype.toString.call(view.buffer), '[object SharedArrayBuffer]');
		assert.equal(view.buffer.byteLength, (4 + IN_SAMPLES + OUT_SAMPLES) * 4, 'one small buffer of its own, not the heap');
	}

	// The processor's views share memory with the mix thread's.
	f.heap.set(Array.from({ length: OUT_SAMPLES }, (_value, index) => index + 1));
	f.mix.library.godot_audio_worklet_ring_write(0, 0, OUT_SAMPLES);
	f.mix.library.godot_audio_worklet_state_add(STATE_SAMPLES_OUT, OUT_SAMPLES);
	assert.deepEqual(Array.from(outBuffer), Array.from(f.heap.subarray(0, OUT_SAMPLES)));
	assert.equal(Atomics.load(state, STATE_SAMPLES_OUT), OUT_SAMPLES);

	// The listener is gone once the ring has arrived.
	f.mix.postMessage({ 'godotAudioWorkletRing': [state, inBuffer, outBuffer] });
	await settle();
	assert.equal(node.messages.filter((message) => message['cmd'] === 'start').length, 1);
	assert.equal(node.connections.length, 1);
});

test('a mix thread no Worker hosts is reported and posts nothing', async () => {
	const f = fixture();
	delete f.main.PThread.pthreads[MIX_THREAD];
	const posted = [];
	f.mix.postMessage = (message) => posted.push(message);
	assert.equal(f.main.library.godot_audio_worklet_create(2), 0);
	f.mix.library.godot_audio_worklet_ring_create(IN_SAMPLES, OUT_SAMPLES);
	await settle();
	assert.equal(f.errors.length, 1);
	assert.match(f.errors[0], /no Worker hosts the mix thread/);
	assert.deepEqual(posted, []);
	assert.deepEqual(f.ctx.nodes[0].connections, []);
});
