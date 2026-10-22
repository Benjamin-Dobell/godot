// Retained, source-only Node VM regression fixture. No browser, game or engine launch.
// Loads production functions unchanged and extracts the actual Blob worker source.
// Media APIs are controlled doubles; this does not qualify browser transfers or Closure.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const sourcePath = process.env.GODOT_CAMERA_SOURCE || fileURLToPath(new URL('../js/libs/library_godot_camera.js', import.meta.url));
const source = readFileSync(sourcePath, 'utf8');
console.log(JSON.stringify({ sourcePath, sourceSha256: createHash('sha256').update(source).digest('hex'), fixture: 'Node VM media doubles; compiled Closure/browser qualification remains separate' }));
const flush = async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); };
const transferred = (message, transfer = []) => structuredClone(message, { transfer });

function bitmap(width = 2, height = 2) {
	return { width, height, closed: 0, close() { this.closed++; } };
}
function videoFrame(width = 2, height = 2, fail = false) {
	return { displayWidth: width, displayHeight: height, visibleRect: { x: 0, y: 0, width, height }, closed: 0, copies: 0,
		async copyTo(buffer) { this.copies++; if (fail) throw new Error('copy failed'); buffer.fill(39); },
		close() { this.closed++; } };
}
function reader() {
	const pending = [];
	return { pending, reads: 0, cancels: 0,
		read() { this.reads++; return new Promise((resolve, reject) => pending.push({ resolve, reject })); },
		push(value) { assert.ok(pending.length, 'reader has a pending read'); pending.shift().resolve({ done: false, value }); },
		fail(error) { assert.ok(pending.length); pending.shift().reject(error); },
		cancel() { this.cancels++; while (pending.length) pending.shift().resolve({ done: true }); return Promise.resolve(); },
	};
}
function storage(bytes, stats) {
	const data = new Uint8ClampedArray(bytes);
	Object.defineProperty(data.buffer, 'transfer', { value(length) {
		stats.detaches++;
		if (stats.throwDetach) throw new Error('detach failed');
		const copy = structuredClone(this, { transfer: [this] });
		return copy.slice(0, length);
	} });
	stats.storages.push(data.buffer);
	return data;
}

function embeddedWorker(workerSource, onPost = null) {
	const stats = { draws: 0, reads: 0, detaches: 0, storages: [], failDraw: false, failRead: false, oversize: false, throwDetach: false, failFramePost: false };
	const messages = [];
	class Canvas {
		constructor(width, height) { this.width = width; this.height = height; }
		getContext() { return {
			drawImage() { stats.draws++; if (stats.failDraw) throw new Error('draw failed'); },
			getImageData: (_x, _y, width, height) => {
				stats.reads++;
				if (stats.failRead) throw new Error('read failed');
				return { data: storage(width * height * 4 + Number(stats.oversize), stats) };
			},
		}; }
	}
	const self = { postMessage(message, transfer = []) {
		if (stats.failFramePost && message.type === 'frameData') throw new Error('frame result transfer failed');
		const copied = transferred(message, transfer);
		messages.push(copied);
		if (onPost) queueMicrotask(() => onPost(copied));
	} };
	const context = vm.createContext({ self, OffscreenCanvas: Canvas, Uint8Array, Uint8ClampedArray, ArrayBuffer, console });
	vm.runInContext(workerSource, context, { filename: 'actual-camera-embedded-worker.js' });
	return { stats, messages, context,
		dispatch: (message) => self.onmessage({ data: message }),
		state: () => vm.runInContext('({ pool: bufferPool.length, bytes: currentBufferSize, capturing: isCapturing })', context),
	};
}

function libraryFixture() {
	let workerSource;
	const workers = [], logs = [], callbacks = [], copies = [], readers = [], raf = [];
	let nextRaf = 1;
	let imageBitmapFactory = () => Promise.resolve(bitmap());
	class Blob {
		constructor(parts) { workerSource = parts.join(''); }
	}
	class Worker {
		constructor(url) {
			assert.equal(url, 'blob:fixture-camera');
			this.sent = [];
			this.terminated = 0;
			this.fixture = embeddedWorker(workerSource, (message) => this.onmessage?.({ data: message }));
			workers.push(this);
		}
		postMessage(message, transfer = []) {
			if (this.throwPost) throw new Error('post failed');
			this.sent.push({ message, transfer });
			const hasMedia = transfer.some((entry) => entry && typeof entry.close === 'function');
			const copied = hasMedia ? message : transferred(message, transfer);
			Promise.resolve(this.fixture.dispatch(copied)).catch((error) => { this.dispatchError = error; });
		}
		terminate() { this.terminated++; }
	}
	class MediaStreamTrackProcessor {
		constructor() { const currentReader = reader(); readers.push(currentReader); this.readable = { getReader: () => currentReader }; }
	}
	const context = vm.createContext({
		autoAddDeps() {}, mergeInto() {}, LibraryManager: { library: {} },
		Blob, URL: { createObjectURL: () => 'blob:fixture-camera', revokeObjectURL() {} }, Worker,
		MediaStreamTrackProcessor, Uint8Array, Uint8ClampedArray, ArrayBuffer, Map, console,
		GodotRuntime: { print: (...args) => logs.push(args), free() {}, malloc: () => 4096, heapCopy() {} },
		GodotConfig: {}, GodotOS: {}, HEAPU8: new Uint8Array(4096),
		requestAnimationFrame: (callback) => { const id = nextRaf++; raf.push({ id, callback }); return id; },
		cancelAnimationFrame: (id) => { const item = raf.find((entry) => entry.id === id); if (item) item.cancelled = true; },
		setTimeout: () => 1, clearTimeout() {},
		createImageBitmap: (...args) => imageBitmapFactory(...args),
	});
	vm.runInContext(source, context, { filename: sourcePath });
	// Emscripten extracts $GodotCamera's values into its runtime object. Copying the
	// values onto this source container preserves the actual function objects and
	// gives their lexical GodotCamera reference the equivalent runtime properties.
	vm.runInContext('Object.assign(GodotCamera, GodotCamera.$GodotCamera); globalThis.cameraRuntime = GodotCamera;', context);
	const camera = context.cameraRuntime;
	camera._heapCopyPixelData = (pixels) => { copies.push([...pixels]); };
	camera._cachedDataPtr = 4096;
	camera.sendGetPixelDataCallback = (callback, ...args) => { callbacks.push(args); return callback(...args); };
	camera.getWorkerBlobUrl();
	return { camera, context, workers, logs, callbacks, copies, readers, raf,
		workerSource: () => workerSource,
		setBitmapFactory: (factory) => { imageBitmapFactory = factory; },
		runRaf: () => { const next = raf.shift(); assert.ok(next, 'scheduled animation frame exists'); if (!next.cancelled) next.callback(); },
	};
}
function cameraResource() {
	return { worker: null, workerFrameInFlight: false, useWebCodecsWorker: true, useWebCodecs: false, useWorker: false,
		frameReader: null, trackProcessor: null, bufferPool: [], bufferPoolSize: 0,
		stream: { active: true, getVideoTracks: () => [{}] },
		video: { videoWidth: 2, videoHeight: 2, readyState: 4, HAVE_ENOUGH_DATA: 4 }, facingMode: 2,
	};
}
function addCamera(fixture, camera = cameraResource()) { fixture.camera.cameras.set('test', camera); return camera; }
function workerBufferReturn(worker, message) {
	const buffer = message.pixelData.buffer;
	return worker.dispatch(transferred({ type: 'returnBuffer', data: { buffer } }, [buffer]));
}

test('actual main VideoFrame sender -> embedded worker -> pixelData consumer -> returnBuffer', async () => {
	const f = libraryFixture(), cam = addCamera(f), received = [];
	f.camera.setupWebCodecsWorkerCapture(cam, 'test', (...args) => received.push(args), 123, () => {});
	const frame = videoFrame();
	f.readers[0].push(frame);
	await flush();
	const sent = f.workers[0].sent.find(({ message }) => message.type === 'videoFrame');
	assert.ok(sent);
	assert.equal(sent.message.data.videoFrame, frame, 'literal VideoFrame wire key');
	assert.equal(sent.transfer[0], frame);
	assert.equal(frame.closed, 1);
	assert.equal(frame.copies, 1);
	assert.equal(received.length, 1);
	assert.equal(f.copies.length, 1);
	assert.deepEqual(f.copies[0], Array(16).fill(39));
	assert.equal(f.workers[0].fixture.state().pool, 4, 'main returns transferred frame buffer');
	assert.equal(cam.workerFrameInFlight, false);
	assert.equal(f.logs.length, 0, 'successful processing does not enter fallback');
	await f.readers[0].cancel();
});

test('actual main ImageBitmap sender -> embedded worker -> pixelData consumer -> returnBuffer', async () => {
	const f = libraryFixture(), cam = addCamera(f), image = bitmap();
	cam.useWebCodecsWorker = false; cam.useWorker = true;
	f.setBitmapFactory(() => Promise.resolve(image));
	f.camera.setupCanvas2DWorkerCapture(cam, 'test', () => {}, 123, () => {});
	f.runRaf(); await flush();
	const sent = f.workers[0].sent.find(({ message }) => message.type === 'frame');
	assert.equal(sent.message.data.imageBitmap, image, 'literal ImageBitmap wire key');
	assert.equal(sent.transfer[0], image);
	assert.equal(image.closed, 1);
	assert.equal(f.callbacks.length, 1);
	assert.equal(f.workers[0].fixture.stats.reads, 1);
	assert.equal(f.workers[0].fixture.stats.detaches, 1);
	assert.equal(f.workers[0].fixture.state().pool, 4);
	assert.equal(f.logs.length, 0);
});

test('native consumer and heap-copy exceptions still return actual producing buffer', () => {
	for (const failure of ['consumer', 'copy']) {
		const f = libraryFixture(), returns = [];
		const data = new Uint8Array(16);
		const producer = { postMessage: (message, transfer) => returns.push(transferred(message, transfer)) };
		if (failure === 'copy') f.camera._heapCopyPixelData = () => { throw new Error('expected copy failure'); };
		assert.throws(() => f.camera.handleWorkerFrameData({ pixelData: data, width: 2, height: 2, facingMode: 2 },
			() => { throw new Error('expected consumer failure'); }, 0, producer), /expected .* failure/);
		assert.equal(returns.length, 1, failure);
		assert.equal(returns[0].type, 'returnBuffer');
		assert.equal(returns[0].data.buffer.byteLength, 16);
		assert.equal(data.buffer.byteLength, 0, 'ownership transfers back despite consumer failure');
	}
});

test('failed return transfer releases storage and preserves primary consumer exception', () => {
	const f = libraryFixture(), stats = { detaches: 0, storages: [] };
	const data = storage(16, stats);
	assert.throws(() => f.camera.handleWorkerFrameData({ pixelData: data, width: 2, height: 2, facingMode: 2 },
		() => { throw new Error('expected consumer failure'); }, 0,
		{ postMessage() { throw new Error('return transfer failed'); } }), /expected consumer failure/);
	assert.equal(data.buffer.byteLength, 0);
	assert.equal(stats.detaches, 1);
});

test('exhausted worker pool skips before draw/getImageData and closes incoming ImageBitmap', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	for (let i = 0; i < 4; i++) await w.dispatch({ type: 'videoFrame', data: { videoFrame: videoFrame(), facingMode: 2 } });
	assert.equal(w.state().pool, 0);
	const image = bitmap();
	await w.dispatch({ type: 'frame', data: { imageBitmap: image, facingMode: 2 } });
	assert.equal(image.closed, 1);
	assert.equal(w.stats.draws, 0);
	assert.equal(w.stats.reads, 0, 'no allocation when no destination buffer exists');
	assert.equal(w.messages.at(-1).type, 'frameSkipped');
	const frame = videoFrame();
	await w.dispatch({ type: 'videoFrame', data: { videoFrame: frame, facingMode: 2 } });
	assert.equal(frame.closed, 1); assert.equal(frame.copies, 0);
	await workerBufferReturn(w, w.messages.find((message) => message.type === 'frameData'));
	assert.equal(w.state().pool, 1);
	const retry = bitmap();
	await w.dispatch({ type: 'frame', data: { imageBitmap: retry, facingMode: 2 } });
	assert.equal(retry.closed, 1); assert.equal(w.stats.reads, 1);
	assert.equal(w.messages.at(-1).type, 'frameData');
});

test('worker closes failed VideoFrame copy and returns destination pool buffer', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	const failed = videoFrame(2, 2, true);
	await w.dispatch({ type: 'videoFrame', data: { videoFrame: failed } });
	assert.equal(failed.closed, 1); assert.equal(w.state().pool, 4);
	assert.equal(w.messages.at(-1).type, 'error');
	const valid = videoFrame();
	await w.dispatch({ type: 'videoFrame', data: { videoFrame: valid } });
	assert.equal(valid.closed, 1); assert.equal(w.messages.at(-1).type, 'frameData');
});

test('worker ImageBitmap draw/read/copy errors return pool buffers and detach any allocated ImageData', async () => {
	for (const failure of ['failDraw', 'failRead', 'oversize']) {
		const f = libraryFixture(), w = embeddedWorker(f.workerSource());
		await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
		w.stats[failure] = true;
		const image = bitmap();
		await w.dispatch({ type: 'frame', data: { imageBitmap: image } });
		assert.equal(image.closed, 1, failure);
		assert.equal(w.state().pool, 4, failure);
		assert.equal(w.messages.at(-1).type, 'error', failure);
		if (failure === 'oversize') { assert.equal(w.stats.detaches, 1); assert.equal(w.stats.storages[0].byteLength, 0); }
	}
});

test('worker pool rejects excess/wrong-size returns and retires all pool state on stop', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	await w.dispatch({ type: 'returnBuffer', data: { buffer: new ArrayBuffer(8) } });
	assert.equal(w.state().pool, 4);
	for (let i = 0; i < 10; i++) await w.dispatch({ type: 'returnBuffer', data: { buffer: new ArrayBuffer(16) } });
	assert.equal(w.state().pool, 4, 'excess returns cannot increase configured pool capacity');
	await w.dispatch({ type: 'stop' });
	assert.equal(w.state().pool, 0); assert.equal(w.state().bytes, 0); assert.equal(w.state().capturing, false);
	const image = bitmap(), frame = videoFrame();
	await w.dispatch({ type: 'frame', data: { imageBitmap: image } });
	await w.dispatch({ type: 'videoFrame', data: { videoFrame: frame } });
	assert.equal(image.closed, 1); assert.equal(frame.closed, 1);
});

test('WebCodecs posted-error and reader-error fallback reuse or retire their owned worker', async () => {
	for (const failure of ['worker-message', 'reader-reject']) {
		const f = libraryFixture(), cam = addCamera(f);
		f.camera.setupWebCodecsWorkerCapture(cam, 'test', () => {}, 123, () => {});
		await flush();
		const old = cam.worker;
		if (failure === 'worker-message') old.onmessage({ data: { type: 'error', message: 'expected fallback' } });
		else f.readers[0].fail(new Error('expected reader failure'));
		await flush();
		assert.equal(cam.useWebCodecsWorker, false);
		assert.equal(cam.useWorker, true);
		assert.ok(cam.worker === old || old.terminated === 1, 'superseded worker must be explicitly retired');
		assert.equal(f.workers.filter((worker) => !worker.terminated).length, 1);
		assert.ok(f.readers[0].cancels > 0);
	}
});

test('late old worker events cannot mutate replacement ownership or invoke consumer', async () => {
	const f = libraryFixture(), cam = addCamera(f);
	cam.useWebCodecsWorker = false; cam.useWorker = true;
	f.camera.setupCanvas2DWorkerCapture(cam, 'test', () => {}, 123, () => {});
	await flush();
	const old = cam.worker, oldMessage = old.onmessage, oldError = old.onerror;
	const replacement = { terminated: 0, sent: [], terminate() { this.terminated++; }, postMessage(message) { this.sent.push(message); } };
	cam.worker = replacement; cam.workerFrameInFlight = true;
	oldMessage({ data: { type: 'frameSkipped' } });
	oldError({ message: 'late old worker error' });
	assert.equal(replacement.terminated, 0);
	assert.equal(cam.worker, replacement);
	assert.equal(cam.workerFrameInFlight, true);
	const data = new Uint8Array(16);
	oldMessage({ data: { type: 'frameData', pixelData: data, width: 2, height: 2, facingMode: 2 } });
	await flush();
	assert.equal(f.callbacks.length, 0);
	assert.equal(replacement.sent.length, 0, 'old frame buffer is never recycled to replacement');
	assert.ok(data.buffer.byteLength === 0 || old.sent.some(({ message }) => message.type === 'returnBuffer'), 'late storage is returned to producer or explicitly released');
});

test('deferred ImageBitmap from old camera cannot enter replacement camera worker', async () => {
	const f = libraryFixture(), oldCam = addCamera(f);
	oldCam.useWebCodecsWorker = false; oldCam.useWorker = true;
	let resolveImage;
	f.setBitmapFactory(() => new Promise((resolve) => { resolveImage = resolve; }));
	f.camera.setupCanvas2DWorkerCapture(oldCam, 'test', () => {}, 123, () => {});
	f.runRaf(); await flush();
	const replacement = cameraResource(); replacement.useWorker = true;
	replacement.worker = { sent: [], postMessage(message) { this.sent.push(message); } };
	f.camera.cameras.set('test', replacement);
	const image = bitmap(); resolveImage(image); await flush();
	assert.equal(image.closed, 1);
	assert.equal(replacement.worker.sent.length, 0);
	assert.equal(replacement.workerFrameInFlight, false);
});

test('late old frameReader completion closes frame without using replacement camera', async () => {
	const f = libraryFixture(), oldCam = addCamera(f);
	f.camera.setupWebCodecsWorkerCapture(oldCam, 'test', () => {}, 123, () => {});
	const replacement = cameraResource();
	replacement.worker = { sent: [], postMessage(message) { this.sent.push(message); } };
	f.camera.cameras.set('test', replacement);
	const frame = videoFrame(); f.readers[0].push(frame); await flush();
	assert.equal(frame.closed, 1);
	assert.equal(replacement.worker.sent.length, 0);
	assert.equal(replacement.workerFrameInFlight, false);
	assert.equal(f.workers[0].sent.filter(({ message }) => message.type === 'videoFrame').length, 0);
});

test('missing worker URL and constructor failure enable main-thread WebCodecs fallback', () => {
	for (const failure of ['url', 'constructor']) {
		const f = libraryFixture(), cam = addCamera(f), fallback = [];
		f.camera.setupWebCodecsCapture = (actual) => fallback.push({ camera: actual, useWebCodecs: actual.useWebCodecs, useWebCodecsWorker: actual.useWebCodecsWorker });
		if (failure === 'url') f.camera.getWorkerBlobUrl = () => null;
		else f.context.Worker = class { constructor() { throw new Error('expected worker constructor failure'); } };
		f.camera.setupWebCodecsWorkerCapture(cam, 'test', () => {}, 123, () => {});
		assert.equal(fallback.length, 1);
		assert.equal(fallback[0].camera, cam);
		assert.equal(fallback[0].useWebCodecs, true);
		assert.equal(fallback[0].useWebCodecsWorker, false);
	}
});


test('worker frame-result transfer failure restores destination ownership', async () => {
	for (const kind of ['videoFrame', 'frame']) {
		const f = libraryFixture(), w = embeddedWorker(f.workerSource());
		await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
		w.stats.failFramePost = true;
		const media = kind === 'videoFrame' ? videoFrame() : bitmap();
		await w.dispatch({ type: kind, data: { [kind === 'videoFrame' ? 'videoFrame' : 'imageBitmap']: media } });
		assert.equal(media.closed, 1); assert.equal(w.state().pool, 4);
		assert.equal(w.messages.at(-1).type, 'error');
	}
});

test('VideoFrame metadata failure still closes the incoming frame', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	const frame = videoFrame();
	Object.defineProperty(frame, 'visibleRect', { get() { throw new Error('metadata failed'); } });
	await w.dispatch({ type: 'videoFrame', data: { videoFrame: frame } });
	assert.equal(frame.closed, 1); assert.equal(w.state().pool, 4);
	assert.equal(w.messages.at(-1).type, 'error');
});

test('ImageData detach failure does not lose a destination pool buffer', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	w.stats.throwDetach = true;
	const image = bitmap();
	await w.dispatch({ type: 'frame', data: { imageBitmap: image } });
	assert.equal(image.closed, 1);
	assert.equal(w.state().pool, 4);
	assert.equal(w.messages.at(-1).type, 'error');
});

test('secondary return/detach errors do not mask primary consumer failure', () => {
	const f = libraryFixture(), stats = { detaches: 0, storages: [], throwDetach: true };
	const data = storage(16, stats);
	assert.throws(() => f.camera.handleWorkerFrameData({ pixelData: data, width: 2, height: 2, facingMode: 2 },
		() => { throw new Error('expected consumer failure'); }, 0,
		{ postMessage() { throw new Error('return transfer failed'); } }), /expected consumer failure/);
	assert.equal(stats.detaches, 1);
});


test('combined ImageData copy/detach failure returns each partial-pool buffer only once', async () => {
	const f = libraryFixture(), w = embeddedWorker(f.workerSource());
	await w.dispatch({ type: 'init', data: { width: 2, height: 2 } });
	for (let i = 0; i < 2; i++) await w.dispatch({ type: 'videoFrame', data: { videoFrame: videoFrame() } });
	assert.equal(w.state().pool, 2);
	w.stats.oversize = true; w.stats.throwDetach = true;
	const image = bitmap();
	await w.dispatch({ type: 'frame', data: { imageBitmap: image } });
	assert.equal(image.closed, 1);
	assert.equal(w.state().pool, 2, 'both failures return exactly the one acquired buffer');
	assert.equal(vm.runInContext('new Set(bufferPool).size', w.context), 2, 'pool contains unique buffer identities');
	assert.equal(w.messages.at(-1).type, 'error');
});
