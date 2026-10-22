/**************************************************************************/
/*  library_godot_camera.js                                               */
/**************************************************************************/
/*                         This file is part of:                          */
/*                             GODOT ENGINE                               */
/*                        https://godotengine.org                         */
/**************************************************************************/
/* Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md). */
/* Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.                  */
/*                                                                        */
/* Permission is hereby granted, free of charge, to any person obtaining  */
/* a copy of this software and associated documentation files (the        */
/* "Software"), to deal in the Software without restriction, including    */
/* without limitation the rights to use, copy, modify, merge, publish,    */
/* distribute, sublicense, and/or sell copies of the Software, and to     */
/* permit persons to whom the Software is furnished to do so, subject to  */
/* the following conditions:                                              */
/*                                                                        */
/* The above copyright notice and this permission notice shall be         */
/* included in all copies or substantial portions of the Software.        */
/*                                                                        */
/* THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,        */
/* EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF     */
/* MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. */
/* IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY   */
/* CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,   */
/* TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE      */
/* SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.                 */
/**************************************************************************/

/**
 * @typedef {{
 *   deviceId: string
 *   label: string
 *   index: number
 * }} CameraInfo
 *
 * @typedef {{
 *   video: HTMLVideoElement|null
 *   canvas: (HTMLCanvasElement|OffscreenCanvas)|null
 *   canvasContext: (CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D)|null
 *   stream: MediaStream|null
 *   animationFrameId: number|null
 *   captureTimerId: number|null
 *   lastCapturedVideoTime: number|null
 *   permissionListener: Function|null
 *   permissionStatus: PermissionStatus|null
 *   trackProcessor: MediaStreamTrackProcessor|null
 *   frameReader: ReadableStreamDefaultReader|null
 *   worker: Worker|null
 *   useWebCodecsWorker: boolean
 *   useWebCodecs: boolean
 *   useWorker: boolean
 *   workerFrameInFlight: boolean
 *   startGeneration: number
 * }} CameraResource
 */

const GodotCamera = {
	$GodotCamera__deps: ['$GodotRuntime', '$GodotConfig', '$GodotOS'],
	$GodotCamera__postset: 'GodotOS.atexit(function(resolve, reject) { GodotCamera.cleanup(); resolve(); });',
	$GodotCamera: {
		/**
		 * Map to manage resources for each camera.
		 * @type {Map<string, CameraResource>}
		 */
		cameras: new Map(),

		/**
		 * Cached result of Web Worker support check.
		 * @type {boolean|null}
		 */
		workerSupported: null,

		/**
		 * Blob URL for the camera worker script.
		 * @type {string|null}
		 */
		workerBlobUrl: null,

		/**
		 * Cached Wasm heap pointer for frame data copy.
		 * Avoids per-frame malloc/free overhead and fragmentation.
		 * @type {number}
		 */
		_cachedDataPtr: 0,

		/**
		 * Size of the cached Wasm heap buffer.
		 * @type {number}
		 */
		_cachedDataSize: 0,

		/**
		 * Copies pixel data into the cached Wasm heap buffer, reallocating if the size changed.
		 * @param {Uint8Array} p_data - Pixel data to copy.
		 */
		_heapCopyPixelData(p_data) {
			if (GodotCamera._cachedDataSize !== p_data.length) {
				if (GodotCamera._cachedDataPtr) {
					GodotRuntime.free(GodotCamera._cachedDataPtr);
				}
				GodotCamera._cachedDataPtr = GodotRuntime.malloc(p_data.length);
				GodotCamera._cachedDataSize = p_data.length;
			}
			GodotRuntime.heapCopy(HEAPU8, p_data, GodotCamera._cachedDataPtr);
		},

		/**
		 * Number of buffers kept in a camera's main-thread frame buffer pool.
		 * Matches the worker's own POOL_SIZE (see the embedded worker code in
		 * getWorkerBlobUrl) so both paths behave consistently under load.
		 */
		MAIN_THREAD_POOL_SIZE: 4,

		/**
		 * How long getUserMedia() is allowed to hang before camera start fails
		 * cleanly instead of waiting forever. Generous, so a slow-but-legitimate
		 * human response to the permission prompt is not mistaken for a hang.
		 */
		GET_USER_MEDIA_TIMEOUT_MS: 30000,

		/**
		 * How long video.play() is allowed to hang once the stream is already live.
		 * Much shorter than GET_USER_MEDIA_TIMEOUT_MS: nothing here waits on the user.
		 */
		VIDEO_PLAY_TIMEOUT_MS: 5000,

		/**
		 * Gives back the storage of a frame read with Canvas 2D's getImageData() once its
		 * pixels have been copied out. getImageData() allocates a frame-sized buffer on every
		 * call and otherwise only the collector frees it; at camera frame rates that is tens
		 * to hundreds of megabytes of dead buffers a second. Detaching the buffer
		 * (ArrayBuffer.prototype.transfer, Safari 17.4, Chrome 114, Firefox 122) frees it now.
		 * @param {Uint8ClampedArray} pixelData The `data` of an ImageData that is not used again
		 */
		releaseImageDataStorage: function (pixelData) {
			const buffer = pixelData.buffer;
			// Bracket access: the name is not in every Closure externs set and must not be renamed.
			if (typeof buffer['transfer'] === 'function') {
				buffer['transfer'](0);
			}
		},

		/**
		 * Ensures a camera's main-thread buffer pool holds MAIN_THREAD_POOL_SIZE
		 * buffers of the given size, reallocating the whole pool if the required
		 * size changed (e.g. a resolution change). Only meaningful for capture
		 * paths that own a caller-supplied destination buffer (WebCodecs' copyTo);
		 * Canvas 2D's getImageData() always allocates its own buffer internally and
		 * cannot be pooled at this level.
		 * @param {CameraResource} camera Camera resource
		 * @param {number} requiredSize Required buffer size in bytes
		 */
		ensureMainThreadBufferPool: function (camera, requiredSize) {
			if (camera.bufferPoolSize === requiredSize) {
				return;
			}
			camera.bufferPoolSize = requiredSize;
			camera.bufferPool = [];
			for (let i = 0; i < GodotCamera.MAIN_THREAD_POOL_SIZE; i++) {
				camera.bufferPool.push(new ArrayBuffer(requiredSize));
			}
		},

		/**
		 * Acquires a buffer from a camera's main-thread pool.
		 * @param {CameraResource} camera Camera resource
		 * @returns {ArrayBuffer|null} A pooled buffer, or null if the pool is
		 *   momentarily exhausted (caller should skip the frame, not allocate).
		 */
		acquireMainThreadBuffer: function (camera) {
			if (camera.bufferPool.length === 0) {
				return null;
			}
			return camera.bufferPool.pop();
		},

		/**
		 * Returns a buffer to a camera's main-thread pool, if it still matches the
		 * pool's current size (a resolution change may have invalidated it since
		 * this buffer was acquired).
		 * @param {CameraResource} camera Camera resource
		 * @param {ArrayBuffer} buffer Buffer to return
		 */
		releaseMainThreadBuffer: function (camera, buffer) {
			if (buffer && buffer.byteLength === camera.bufferPoolSize) {
				camera.bufferPool.push(buffer);
			}
		},

		/**
		 * Awaits a promise with a timeout, so a getUserMedia()/play() call that
		 * never settles (stuck permission prompt, OS-level camera arbitration)
		 * cannot hang camera startup forever.
		 * @param {Promise<*>} promise Promise to await
		 * @param {number} timeoutMs Timeout in milliseconds
		 * @param {string} timeoutMessage Error message on timeout
		 * @returns {Promise<*>}
		 */
		waitWithTimeout: function (promise, timeoutMs, timeoutMessage) {
			let timeoutId = null;
			const timeoutPromise = new Promise((_, reject) => {
				timeoutId = setTimeout(() => {
					reject(new Error(timeoutMessage));
				}, timeoutMs);
			});
			return Promise.race([promise, timeoutPromise]).finally(() => {
				if (timeoutId !== null) {
					clearTimeout(timeoutId);
				}
			});
		},

		/**
		 * Stops all tracks in a stream.
		 * @param {MediaStream|null} stream Stream to stop
		 * @returns {void}
		 */
		stopStream: function (stream) {
			if (!stream) {
				return;
			}
			stream.getTracks().forEach((track) => track.stop());
		},

		/**
		 * Opens a camera stream with a timeout. If the timeout fires first, the
		 * getUserMedia() call itself is not aborted by the browser - it may still
		 * resolve later with a live stream nothing is using. That late stream is
		 * stopped as soon as it arrives so its camera track cannot stay open.
		 * @param {MediaStreamConstraints} constraints getUserMedia constraints
		 * @param {number} timeoutMs Timeout in milliseconds
		 * @param {string} timeoutMessage Error message on timeout
		 * @returns {Promise<MediaStream>}
		 */
		getUserMediaWithTimeout: function (constraints, timeoutMs, timeoutMessage) {
			const streamPromise = navigator.mediaDevices.getUserMedia(constraints);
			return GodotCamera.waitWithTimeout(streamPromise, timeoutMs, timeoutMessage).catch((error) => {
				streamPromise.then((stream) => {
					GodotCamera.stopStream(stream);
				}, () => {});
				throw error;
			});
		},

		defaultMinimumCapabilities: {
			'width': {
				'min': 1,
				'max': 1280,
			},
			'height': {
				'min': 1,
				'max': 720,
			},
		},

		/**
		 * Common resolutions to check against camera capabilities.
		 */
		commonResolutions: [
			{ width: 320, height: 240 }, // QVGA (4:3)
			{ width: 352, height: 288 }, // CIF (4:3) - Video conferencing
			{ width: 640, height: 480 }, // VGA (4:3)
			{ width: 1024, height: 768 }, // XGA (4:3)
			{ width: 1280, height: 720 }, // HD 720p (16:9)
			{ width: 1280, height: 960 }, // SXGA- (4:3)
			{ width: 1600, height: 1200 }, // UXGA (4:3)
			{ width: 1920, height: 1080 }, // Full HD 1080p (16:9)
			{ width: 2560, height: 1440 }, // QHD 1440p (16:9)
			{ width: 3840, height: 2160 }, // 4K UHD 2160p (16:9)
		],

		/**
		 * Gets supported formats based on capabilities.
		 * @param {Object} capabilities MediaTrackCapabilities object
		 * @returns {Array<{width: number, height: number, frameRate: number}>} Supported resolutions with frame rate
		 */
		getSupportedFormats: function (capabilities) {
			const widthRange = capabilities.width || this.defaultMinimumCapabilities.width;
			const heightRange = capabilities.height || this.defaultMinimumCapabilities.height;
			const frameRateRange = capabilities.frameRate || { min: 1, max: 30 };
			const maxFrameRate = frameRateRange.max || 30;

			return this.commonResolutions
				.filter((res) => res.width >= (widthRange.min || 1)
					&& res.width <= (widthRange.max || 9999)
					&& res.height >= (heightRange.min || 1)
					&& res.height <= (heightRange.max || 9999))
				.map((res) => ({
					'width': res.width,
					'height': res.height,
					'frameRate': maxFrameRate,
				}));
		},

		/**
		 * Returns the actual visible pixel rectangle for a VideoFrame.
		 * Some camera frames are coded with padding/crop metadata; copying from (0, 0)
		 * with display dimensions can read only the top-left portion of a portrait feed.
		 * @param {VideoFrame} videoFrame Source frame.
		 * @returns {{x: number, y: number, width: number, height: number}} Copy rectangle.
		 */
		getVideoFrameVisibleRect: function (videoFrame) {
			const visibleRect = videoFrame.visibleRect;
			if (visibleRect && visibleRect.width > 0 && visibleRect.height > 0) {
				return {
					x: visibleRect.x,
					y: visibleRect.y,
					width: visibleRect.width,
					height: visibleRect.height,
				};
			};

			return {
				x: 0,
				y: 0,
				width: videoFrame.displayWidth,
				height: videoFrame.displayHeight,
			};
		},

		/**
		 * Checks if WebCodecs API is supported for camera capture.
		 * @returns {boolean} True if MediaStreamTrackProcessor and VideoFrame are available
		 */
		isWebCodecsSupported: function () {
			return 'MediaStreamTrackProcessor' in window && 'VideoFrame' in window;
		},

		/**
		 * Checks if Web Worker for camera frame processing is supported.
		 * Requires Worker, OffscreenCanvas, and createImageBitmap support.
		 * @returns {boolean} True if worker-based capture is supported
		 */
		isWorkerSupported: function () {
			if (this.workerSupported !== null) {
				return this.workerSupported;
			}

			try {
				// Check for Worker support
				if (typeof Worker === 'undefined') {
					this.workerSupported = false;
					return false;
				}

				// Check for OffscreenCanvas support (required in worker)
				if (typeof OffscreenCanvas === 'undefined') {
					this.workerSupported = false;
					return false;
				}

				// Check for createImageBitmap support (required for transferring frames)
				if (typeof createImageBitmap === 'undefined') {
					this.workerSupported = false;
					return false;
				}

				this.workerSupported = true;
				// Web Worker supported.
			} catch (e) {
				// Web Worker not supported.
				this.workerSupported = false;
			}

			return this.workerSupported;
		},

		/**
		 * Creates or returns the Blob URL for the camera worker script.
		 * The worker is embedded as inline code to avoid external file dependencies.
		 * @returns {string|null} Blob URL for the worker, or null if creation fails
		 */
		getWorkerBlobUrl: function () {
			if (this.workerBlobUrl) {
				return this.workerBlobUrl;
			}

			// Worker code embedded as a string.
			// Supports both VideoFrame (WebCodecs) and ImageBitmap (Canvas 2D) processing.
			const workerCode = `
// Worker state
let canvas = null;
let canvasContext = null;
let width = 0;
let height = 0;
let isCapturing = false;

// Buffer pool state
let bufferPool = [];
let currentBufferSize = 0;
const POOL_SIZE = 4;

function ensureBufferPool(requiredSize) {
	if (requiredSize === currentBufferSize) {
		return;
	}
	// Resolution changed - reallocate pool.
	currentBufferSize = requiredSize;
	bufferPool = [];
	for (let i = 0; i < POOL_SIZE; i++) {
		bufferPool.push(new ArrayBuffer(currentBufferSize));
	}
}

function acquireBuffer() {
	if (bufferPool.length === 0) {
		return null;
	}
	return bufferPool.pop();
}

function releaseBuffer(buffer) {
	if (isCapturing && buffer && buffer.byteLength === currentBufferSize && bufferPool.length < POOL_SIZE) {
		bufferPool.push(buffer);
	}
}

// Process ImageBitmap using Canvas 2D (fallback method)
function processImageBitmap(imageBitmap) {
	let arrayBuffer = null;
	let imageData = null;
	try {
		const frameWidth = imageBitmap.width;
		const frameHeight = imageBitmap.height;

		if (canvas.width !== frameWidth || canvas.height !== frameHeight) {
			canvas.width = frameWidth;
			canvas.height = frameHeight;
			width = frameWidth;
			height = frameHeight;
			canvasContext = canvas.getContext('2d', { willReadFrequently: true });
		}

		const requiredSize = width * height * 4;
		ensureBufferPool(requiredSize);

		arrayBuffer = acquireBuffer();
		if (arrayBuffer === null) {
			return null;
		}

		canvasContext.drawImage(imageBitmap, 0, 0, width, height);
		imageData = canvasContext.getImageData(0, 0, width, height);
		const poolBuffer = new Uint8Array(arrayBuffer);
		poolBuffer.set(imageData.data);

		return {
			pixelData: poolBuffer,
			width: width,
			height: height,
		};
	} catch (error) {
		releaseBuffer(arrayBuffer);
		arrayBuffer = null;
		throw error;
	} finally {
		try {
			// Canvas readback allocates its own storage, including on failed copies.
			if (imageData && typeof imageData.data.buffer.transfer === 'function') {
				imageData.data.buffer.transfer(0);
			}
		} catch (error) {
			releaseBuffer(arrayBuffer);
			throw error;
		} finally {
			imageBitmap.close();
		}
	}
}

// Process VideoFrame using WebCodecs copyTo (most efficient)
async function processVideoFrame(videoFrame) {
	let arrayBuffer = null;
	try {
		const visibleRect = videoFrame.visibleRect;
		const copyRect = visibleRect && visibleRect.width > 0 && visibleRect.height > 0
			? {
				x: visibleRect.x,
				y: visibleRect.y,
				width: visibleRect.width,
				height: visibleRect.height,
			}
			: {
				x: 0,
				y: 0,
				width: videoFrame.displayWidth,
				height: videoFrame.displayHeight,
			};
		const frameWidth = copyRect.width;
		const frameHeight = copyRect.height;
		const requiredSize = frameWidth * frameHeight * 4;

		ensureBufferPool(requiredSize);

		arrayBuffer = acquireBuffer();
		if (arrayBuffer === null) {
			return null;
		}

		const pixelBuffer = new Uint8Array(arrayBuffer);

		await videoFrame.copyTo(pixelBuffer, {
			rect: copyRect,
			layout: [{ offset: 0, stride: frameWidth * 4 }],
			format: 'RGBA',
		});

		return {
			pixelData: pixelBuffer,
			width: frameWidth,
			height: frameHeight,
		};
	} catch (e) {
		// Return the buffer to the pool so it is not permanently lost on error.
		releaseBuffer(arrayBuffer);
		throw e;
	} finally {
		videoFrame.close();
	}
}

function sendFrameData(result, facingMode) {
	try {
		self.postMessage(
			{ type: 'frameData', pixelData: result.pixelData, width: result.width, height: result.height, facingMode },
			[result.pixelData.buffer]
		);
	} catch (error) {
		releaseBuffer(result.pixelData.buffer);
		throw error;
	}
}

self.onmessage = async function(event) {
	const { type, data } = event.data;

	switch (type) {
	case 'init':
		canvas = new OffscreenCanvas(data.width || 640, data.height || 480);
		width = data.width || 640;
		height = data.height || 480;
		canvasContext = canvas.getContext('2d', { willReadFrequently: true });
		isCapturing = true;
		currentBufferSize = width * height * 4;
		bufferPool = [];
		for (let i = 0; i < POOL_SIZE; i++) {
			bufferPool.push(new ArrayBuffer(currentBufferSize));
		}
		self.postMessage({ type: 'initialized' });
		break;

	case 'returnBuffer':
		releaseBuffer(data.buffer);
		break;

	case 'videoFrame':
		// WebCodecs VideoFrame processing
		if (!isCapturing) {
			if (data.videoFrame) {
				data.videoFrame.close();
			}
			// The main thread gates on a single in-flight frame, so every 'videoFrame'
			// message must be answered or capture stalls permanently.
			self.postMessage({ type: 'frameSkipped', reason: 'notCapturing' });
			return;
		}

		if (!data.videoFrame) {
			// Reject a missing payload so the main thread can select a fallback.
			self.postMessage({ type: 'error', message: 'videoFrame message contained no VideoFrame' });
			return;
		}

		try {
			const result = await processVideoFrame(data.videoFrame);
			if (result === null) {
				self.postMessage({ type: 'frameSkipped', reason: 'bufferPoolEmpty' });
				return;
			}
			sendFrameData(result, data.facingMode);
		} catch (error) {
			self.postMessage({
				type: 'error',
				message: error.message,
			});
		}
		break;

	case 'frame':
		// Canvas 2D ImageBitmap processing (fallback)
		if (!isCapturing || !canvas) {
			if (data.imageBitmap) {
				data.imageBitmap.close();
			}
			// The main thread gates on a single in-flight frame, so every 'frame'
			// message must be answered or capture stalls permanently.
			self.postMessage({ type: 'frameSkipped', reason: 'notCapturing' });
			return;
		}

		if (!data.imageBitmap) {
			// Reject a missing payload so the main thread can select a fallback.
			self.postMessage({ type: 'error', message: 'frame message contained no ImageBitmap' });
			return;
		}

		try {
			const result = processImageBitmap(data.imageBitmap);
			if (result === null) {
				self.postMessage({ type: 'frameSkipped', reason: 'bufferPoolEmpty' });
				return;
			}
			sendFrameData(result, data.facingMode);
		} catch (error) {
			self.postMessage({
				type: 'error',
				message: error.message,
			});
		}
		break;

	case 'stop':
		isCapturing = false;
		canvas = null;
		canvasContext = null;
		bufferPool = [];
		currentBufferSize = 0;
		self.postMessage({ type: 'stopped' });
		break;

	default:
		console.warn('Unknown message type:', type);
	}
};
`;

			try {
				const blob = new Blob([workerCode], { type: 'application/javascript' });
				this.workerBlobUrl = URL.createObjectURL(blob);
				return this.workerBlobUrl;
			} catch (e) {
				GodotRuntime.print('Failed to create worker blob URL:', e.message);
				return null;
			}
		},

		/**
		 * Cleanup all camera resources.
		 * @returns {void}
		 */
		cleanup: function () {
			this.api.stop();

			// Free cached Wasm heap buffer.
			if (this._cachedDataPtr) {
				GodotRuntime.free(this._cachedDataPtr);
				this._cachedDataPtr = 0;
				this._cachedDataSize = 0;
			}

			// Revoke worker blob URL to free memory.
			if (this.workerBlobUrl) {
				URL.revokeObjectURL(this.workerBlobUrl);
				this.workerBlobUrl = null;
			}
		},

		/**
		 * Sends a JSON result to the callback function.
		 * @param {Function} callback Callback function pointer
		 * @param {number} callbackPtr Context value to pass to callback
		 * @param {number} context Context value to pass to callback
		 * @param {Object} result Result object to stringify
		 * @returns {void}
		 */
		sendCamerasCallbackResult: function (callback, callbackPtr, context, result) {
			const jsonStr = JSON.stringify(result);
			const strPtr = GodotRuntime.allocString(jsonStr);
			callback(context, callbackPtr, strPtr);
			GodotRuntime.free(strPtr);
		},

		/**
		 * Sends pixel data or error to the callback function.
		 * @param {Function} callback Callback function pointer
		 * @param {number} context Context value to pass to callback
		 * @param {number} dataPtr Pointer to pixel data
		 * @param {number} dataLen Length of pixel data
		 * @param {number} width Image width
		 * @param {number} height Image height
		 * @param {number} facingMode Camera facing mode (0=unknown, 1=user/front, 2=environment/back)
		 * @param {string|null} errorMsg Error message if any
		 * @returns {void}
		 */
		sendGetPixelDataCallback: function (callback, context, dataPtr, dataLen, width, height, facingMode, errorMsg) {
			const errorMsgPtr = errorMsg ? GodotRuntime.allocString(errorMsg) : 0;
			callback(context, dataPtr, dataLen, width, height, facingMode, errorMsgPtr);
			if (errorMsgPtr) {
				GodotRuntime.free(errorMsgPtr);
			}
		},

		/**
		 * Handles a 'frameData' message from a worker and forwards it to the C++ callback.
		 * @param {Object} eventData Worker message event.data
		 * @param {Function} callback Callback function pointer
		 * @param {number} context Context value to pass to callback
		 * @returns {void}
		 */
		handleWorkerFrameData: function (eventData, callback, context, worker) {
			// The worker is an opaque string to Closure. Keep its wire keys literal.
			const pixelData = eventData['pixelData'];
			try {
				GodotCamera._heapCopyPixelData(pixelData);
				GodotCamera.sendGetPixelDataCallback(
					callback,
					context,
					GodotCamera._cachedDataPtr,
					pixelData.length,
					eventData['width'],
					eventData['height'],
					eventData['facingMode'],
					null
				);
			} finally {
				GodotCamera.returnWorkerFrameBuffer(eventData, worker);
			}
		},

		returnWorkerFrameBuffer: function (eventData, worker) {
			const pixelData = eventData['pixelData'];
			if (pixelData && pixelData.buffer.byteLength > 0) {
				try {
					if (worker) {
						worker.postMessage(
							{ 'type': 'returnBuffer', 'data': { 'buffer': pixelData.buffer } },
							[pixelData.buffer]
						);
						return;
					}
				} catch (error) {
					GodotRuntime.print('Failed to return camera worker buffer:', error.message);
				}
				try {
					GodotCamera.releaseImageDataStorage(pixelData);
				} catch (error) {
					GodotRuntime.print('Failed to release camera worker buffer:', error.message);
				}
			}
		},

		stopWorker: function (camera) {
			const worker = camera.worker;
			camera.worker = null;
			if (worker) {
				worker.onmessage = null;
				worker.onerror = null;
				worker.terminate();
			}
		},

		/**
		 * Converts facingMode string to numeric value.
		 * @param {MediaStream|null} stream Media stream to get facing mode from
		 * @returns {number} 0=unknown, 1=user/front, 2=environment/back
		 */
		getFacingMode: function (stream) {
			if (!stream) {
				return 0;
			}
			const [videoTrack] = stream.getVideoTracks();
			if (!videoTrack) {
				return 0;
			}
			const settings = videoTrack.getSettings();
			switch (settings.facingMode) {
			case 'user':
				return 1; // Front camera
			case 'environment':
				return 2; // Back camera
			default:
				return 0; // Unknown
			}
		},

		/**
		 * Returns true when the pending startup work still belongs to the active camera entry.
		 * Prevents async `getUserMedia()` / `play()` continuations from reviving a camera after `stop()`.
		 * @param {Map<string, CameraResource>} cameras Active camera map
		 * @param {string} cameraId Camera identifier
		 * @param {CameraResource} camera Camera resource captured by the startup coroutine
		 * @param {number} startGeneration Monotonic startup token
		 * @returns {boolean}
		 */
		isCurrentCameraStart: function (cameras, cameraId, camera, startGeneration) {
			const currentCamera = cameras.get(cameraId);
			return currentCamera === camera && currentCamera.startGeneration === startGeneration;
		},

		/**
		 * Cleans up local startup resources that never became, or no longer are, the active camera session.
		 * @param {{
		 *   video?: HTMLVideoElement|null,
		 *   stream?: MediaStream|null,
		 *   permissionStatus?: PermissionStatus|null,
		 *   permissionListener?: Function|null
		 * }} resources
		 * @returns {void}
		 */
		releasePendingCameraStart: function (resources) {
			const video = resources.video || null;
			const stream = resources.stream || null;
			const permissionStatus = resources.permissionStatus || null;
			const permissionListener = resources.permissionListener || null;

			if (permissionListener && permissionStatus) {
				permissionStatus.removeEventListener('change', permissionListener);
			}

			if (stream) {
				stream.getTracks().forEach((track) => track.stop());
			}

			if (video) {
				// Release the media resource before removal - DOM garbage collection of the
				// node does not guarantee prompt teardown of the underlying decoder.
				video.pause();
				video.srcObject = null;
				video.load();
				if (video.parentNode) {
					video.parentNode.removeChild(video);
				}
			}
		},

		/**
		 * Commits async startup resources to the active camera entry after its generation was checked.
		 * @param {CameraResource} camera Camera resource
		 * @param {{
		 *   video?: HTMLVideoElement|null,
		 *   stream?: MediaStream|null,
		 *   permissionStatus?: PermissionStatus|null,
		 *   permissionListener?: Function|null
		 * }} resources
		 * @returns {void}
		 */
		commitCameraStartResources: function (camera, resources) {
			if (resources.video) {
				camera.video = resources.video;
			}
			if (resources.stream) {
				camera.stream = resources.stream;
			}
			if (resources.permissionStatus && resources.permissionListener) {
				camera.permissionStatus = resources.permissionStatus;
				camera.permissionListener = resources.permissionListener;
			}
		},

		/**
		 * Discards a camera resource created by a failed or canceled start: cleans up
		 * whatever was already committed to it, then removes the cameras Map entry if
		 * this is still the current entry for cameraId (a newer start may already have
		 * replaced it).
		 * @param {string} cameraId Camera identifier
		 * @param {CameraResource} camera Camera resource
		 * @returns {void}
		 */
		discardCamera: function (cameraId, camera) {
			GodotCamera.cleanupCamera(camera);
			if (GodotCamera.cameras.get(cameraId) === camera) {
				GodotCamera.cameras.delete(cameraId);
			}
		},

		/**
		 * Queries camera permission state when supported and returns a listener to clean up later.
		 * @param {string} cameraId Camera identifier
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {Promise<{permissionStatus: PermissionStatus|null, permissionListener: Function|null}>}
		 */
		queryCameraPermission: async function (cameraId, context, deniedCallback) {
			if (!navigator.permissions || !navigator.permissions.query) {
				return { permissionStatus: null, permissionListener: null };
			}

			try {
				const permissionStatus = await navigator.permissions.query({ name: 'camera' });
				const permissionListener = () => {
					if (permissionStatus.state !== 'denied') {
						return;
					}
					GodotRuntime.print('Camera permission denied, stopping stream');
					permissionStatus.removeEventListener('change', permissionListener);
					GodotCamera.api.stop(cameraId);
					deniedCallback(context);
				};
				permissionStatus.addEventListener('change', permissionListener);
				return { permissionStatus, permissionListener };
			} catch (e) {
				// Some browsers don't support 'camera' permission query.
				// This is not critical - we can still use the camera.
				return { permissionStatus: null, permissionListener: null };
			}
		},

		/**
		 * Starts the best available capture path for an initialized camera stream.
		 * @param {CameraResource} camera Camera resource
		 * @param {string} cameraId Camera identifier
		 * @param {Function} callback Callback function for frame data
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {void}
		 */
		startCameraCapture: function (camera, cameraId, callback, context, deniedCallback) {
			camera.facingMode = GodotCamera.getFacingMode(camera.stream);

			// Choose capture method (ordered by efficiency):
			// 1. WebCodecs + Worker: VideoFrame transferred to Worker, copyTo() in Worker
			// 2. Worker Canvas 2D: ImageBitmap transferred to Worker, drawImage + getImageData in Worker
			// 3. WebCodecs (main thread): copyTo() on main thread
			// 4. Canvas 2D (main thread): drawImage + getImageData on main thread
			if (GodotCamera.isWebCodecsSupported() && GodotCamera.isWorkerSupported()) {
				camera.useWebCodecsWorker = true;
				GodotCamera.setupWebCodecsWorkerCapture(camera, cameraId, callback, context, deniedCallback);
			} else if (GodotCamera.isWorkerSupported()) {
				camera.useWorker = true;
				GodotCamera.setupCanvas2DWorkerCapture(camera, cameraId, callback, context, deniedCallback);
			} else if (GodotCamera.isWebCodecsSupported()) {
				camera.useWebCodecs = true;
				GodotCamera.setupWebCodecsCapture(camera, cameraId, callback, context, deniedCallback);
			} else {
				GodotCamera.setupCanvas2DCapture(camera, cameraId, callback, context, deniedCallback);
			}
		},

		/**
		 * Sets up WebCodecs-based frame capture using MediaStreamTrackProcessor.
		 * @param {CameraResource} camera Camera resource
		 * @param {string} cameraId Camera identifier
		 * @param {Function} callback Callback function for frame data
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {void}
		 */
		setupWebCodecsCapture: function (camera, cameraId, callback, context, deniedCallback) {
			const [videoTrack] = camera.stream.getVideoTracks();

			camera.trackProcessor = new MediaStreamTrackProcessor({ track: videoTrack });
			camera.frameReader = camera.trackProcessor.readable.getReader();

			const processFrames = async () => {
				const cameras = GodotCamera.cameras;
				try {
					while (true) {
						const currentCamera = cameras.get(cameraId);
						if (!currentCamera || !currentCamera.useWebCodecs) {
							break;
						}

						// eslint-disable-next-line no-await-in-loop
						const { done, value: videoFrame } = await currentCamera.frameReader.read();
						if (done) {
							break;
						}

						try {
							const copyRect = GodotCamera.getVideoFrameVisibleRect(videoFrame);
							const width = copyRect.width;
							const height = copyRect.height;
							const bufferSize = width * height * 4;
							GodotCamera.ensureMainThreadBufferPool(currentCamera, bufferSize);
							const arrayBuffer = GodotCamera.acquireMainThreadBuffer(currentCamera);
							if (arrayBuffer === null) {
								// Pool momentarily exhausted (e.g. GC has not reclaimed a returned
								// buffer yet); skip this frame rather than allocating an unpooled one.
								continue;
							}
							const pixelBuffer = new Uint8Array(arrayBuffer);

							try {
								// eslint-disable-next-line no-await-in-loop
								await videoFrame.copyTo(pixelBuffer, {
									rect: copyRect,
									layout: [{ offset: 0, stride: width * 4 }],
									format: 'RGBA',
								});
							} catch (copyError) {
								// Return the buffer to the pool so it is not permanently lost on error.
								GodotCamera.releaseMainThreadBuffer(currentCamera, arrayBuffer);
								throw copyError;
							}

							GodotCamera._heapCopyPixelData(pixelBuffer);
							GodotCamera.releaseMainThreadBuffer(currentCamera, arrayBuffer);

							GodotCamera.sendGetPixelDataCallback(
								callback,
								context,
								GodotCamera._cachedDataPtr,
								pixelBuffer.length,
								width,
								height,
								currentCamera.facingMode,
								null
							);
						} finally {
							videoFrame.close();
						}
					}
				} catch (error) {
					GodotRuntime.print('WebCodecs error, falling back to Canvas 2D:', error.message);
					const currentCamera = cameras.get(cameraId);
					if (currentCamera) {
						// Clean up WebCodecs resources before fallback.
						if (currentCamera.frameReader) {
							currentCamera.frameReader.cancel().catch(() => {});
							currentCamera.frameReader = null;
						}
						currentCamera.trackProcessor = null;
						currentCamera.useWebCodecs = false;

						// Fall back to Worker-based Canvas 2D if supported, else main thread.
						if (GodotCamera.isWorkerSupported()) {
							currentCamera.useWorker = true;
							GodotCamera.setupCanvas2DWorkerCapture(currentCamera, cameraId, callback, context, deniedCallback);
						} else {
							GodotCamera.setupCanvas2DCapture(currentCamera, cameraId, callback, context, deniedCallback);
						}
					}
				}
			};

			processFrames();
		},

		/**
		 * Sets up WebCodecs + Worker frame capture.
		 * Uses MediaStreamTrackProcessor to get VideoFrame, transfers to Worker for copyTo().
		 * This is the most efficient method as it offloads processing to a worker thread.
		 * @param {CameraResource} camera Camera resource
		 * @param {string} cameraId Camera identifier
		 * @param {Function} callback Callback function for frame data
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {void}
		 */
		setupWebCodecsWorkerCapture: function (camera, cameraId, callback, context, deniedCallback) {
			camera.useWebCodecsWorker = true;
			camera.useWebCodecs = false;
			camera.useWorker = false;
			const workerUrl = this.getWorkerBlobUrl();
			if (!workerUrl) {
				GodotRuntime.print('Failed to create worker, falling back to WebCodecs main thread');
				camera.useWebCodecsWorker = false;
				camera.useWebCodecs = true;
				this.setupWebCodecsCapture(camera, cameraId, callback, context, deniedCallback);
				return;
			}

			try {
				camera.worker = new Worker(workerUrl);
			} catch (e) {
				GodotRuntime.print('Failed to create worker:', e.message);
				camera.useWebCodecsWorker = false;
				camera.useWebCodecs = true;
				this.setupWebCodecsCapture(camera, cameraId, callback, context, deniedCallback);
				return;
			}

			// Set up MediaStreamTrackProcessor
			const [videoTrack] = camera.stream.getVideoTracks();
			camera.trackProcessor = new MediaStreamTrackProcessor({ track: videoTrack });
			camera.frameReader = camera.trackProcessor.readable.getReader();
			camera.workerFrameInFlight = false;
			const worker = camera.worker;
			const frameReader = camera.frameReader;
			const isCurrent = () => GodotCamera.cameras.get(cameraId) === camera
				&& camera.worker === worker && camera.useWebCodecsWorker;

			// Handle messages from worker
			worker.onmessage = (event) => {
				const type = event.data['type'];
				if (!isCurrent()) {
					GodotCamera.returnWorkerFrameBuffer(event.data, worker);
					return;
				}

				switch (type) {
				case 'frameData':
					try {
						GodotCamera.handleWorkerFrameData(event.data, callback, context, worker);
					} finally {
						if (isCurrent()) {
							camera.workerFrameInFlight = false;
						}
					}
					break;

				case 'frameSkipped':
					// Transient: capture is stopping, or the buffer pool was momentarily
					// empty. No pixel data this round, so just release the single-flight
					// gate and let the loop issue the next frame.
					camera.workerFrameInFlight = false;
					break;

				case 'error':
					GodotRuntime.print('Worker error:', event.data['message']);
					camera.workerFrameInFlight = false;
					// Fall back to Worker Canvas 2D on error
					camera.useWebCodecsWorker = false;
					if (camera.frameReader) {
						camera.frameReader.cancel().catch(() => {});
						camera.frameReader = null;
					}
					camera.trackProcessor = null;
					// Keep the worker for Canvas 2D fallback
					camera.useWorker = true;
					GodotCamera.setupCanvas2DWorkerCapture(camera, cameraId, callback, context, deniedCallback);
					break;

				default:
					break;
				}
			};

			worker.onerror = (error) => {
				if (!isCurrent()) {
					return;
				}
				GodotRuntime.print('Worker error event:', error.message);
				camera.workerFrameInFlight = false;
				camera.useWebCodecsWorker = false;
				if (camera.frameReader) {
					camera.frameReader.cancel().catch(() => {});
					camera.frameReader = null;
				}
				camera.trackProcessor = null;
				GodotCamera.stopWorker(camera);
				// Fall back to WebCodecs main thread
				camera.useWebCodecs = true;
				GodotCamera.setupWebCodecsCapture(camera, cameraId, callback, context, deniedCallback);
			};

			// Initialize the worker
			worker.postMessage({
				'type': 'init',
				'data': { 'width': camera.video.videoWidth || 640, 'height': camera.video.videoHeight || 480 },
			});

			// Start the frame reading loop
			const processFrames = async () => {
				const cameras = GodotCamera.cameras;
				try {
					while (true) {
						const currentCamera = cameras.get(cameraId);
						if (!isCurrent() || camera.frameReader !== frameReader) {
							break;
						}

						// eslint-disable-next-line no-await-in-loop
						const { done, value: videoFrame } = await frameReader.read();
						if (done) {
							break;
						}
						if (!isCurrent() || camera.frameReader !== frameReader) {
							videoFrame.close();
							break;
						}

						if (currentCamera.workerFrameInFlight) {
							videoFrame.close();
							continue;
						}
						currentCamera.workerFrameInFlight = true;

						// Transfer VideoFrame to worker
						try {
							worker.postMessage(
								{
									'type': 'videoFrame',
									'data': {
										'videoFrame': videoFrame,
										'facingMode': currentCamera.facingMode,
									},
								},
								[videoFrame]
							);
						} catch (postMessageError) {
							currentCamera.workerFrameInFlight = false;
							videoFrame.close();
							throw postMessageError;
						}
					}
				} catch (error) {
					GodotRuntime.print('WebCodecs Worker error, falling back:', error.message);
					const currentCamera = cameras.get(cameraId);
					if (isCurrent() && camera.frameReader === frameReader) {
						currentCamera.workerFrameInFlight = false;
						currentCamera.useWebCodecsWorker = false;
						if (currentCamera.frameReader) {
							currentCamera.frameReader.cancel().catch(() => {});
							currentCamera.frameReader = null;
						}
						currentCamera.trackProcessor = null;

						// Fall back to Worker Canvas 2D
						if (currentCamera.worker) {
							currentCamera.useWorker = true;
							GodotCamera.setupCanvas2DWorkerCapture(currentCamera, cameraId, callback, context, deniedCallback);
						} else {
							// Fall back to WebCodecs main thread
							currentCamera.useWebCodecs = true;
							GodotCamera.setupWebCodecsCapture(currentCamera, cameraId, callback, context, deniedCallback);
						}
					}
				}
			};

			processFrames();
		},

		/**
		 * Sets up Canvas 2D-based frame capture (fallback method).
		 *
		 * Unlike setupWebCodecsCapture, this path is not pooled: getImageData()
		 * always allocates its own buffer inside the browser's Canvas
		 * implementation - there is no Canvas API that writes into a
		 * caller-supplied buffer - so there is nothing here for us to pool. The
		 * result is copied directly into the already-reused Wasm heap buffer
		 * (_heapCopyPixelData), same as every other path.
		 * @param {CameraResource} camera Camera resource
		 * @param {string} cameraId Camera identifier
		 * @param {Function} callback Callback function for frame data
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {void}
		 */
		setupCanvas2DCapture: function (camera, cameraId, callback, context, deniedCallback) {
			if (camera.animationFrameId) {
				cancelAnimationFrame(camera.animationFrameId);
			}
			if (camera.captureTimerId) {
				clearTimeout(camera.captureTimerId);
			}
			camera.lastCapturedVideoTime = null;

			// iOS 15 does not expose WebCodecs or OffscreenCanvas, so this path is
			// driven by a timer instead of requestAnimationFrame. The camera track
			// normally produces 30 frames per second; polling at that cadence avoids
			// waking WebContent twice as often while retaining the currentTime gate.
			const [videoTrack] = camera.stream ? camera.stream.getVideoTracks() : [];
			const trackFrameRate = videoTrack && videoTrack.getSettings
				? videoTrack.getSettings().frameRate
				: null;
			camera.captureIntervalMs = Number.isFinite(trackFrameRate) && trackFrameRate > 0
				? Math.max(33, Math.round(1000 / trackFrameRate))
				: 33;

			const captureFrame = () => {
				const cameras = GodotCamera.cameras;
				const currentCamera = cameras.get(cameraId);
				if (!currentCamera) {
					return;
				}

				const { video, stream } = currentCamera;

				if (!stream || !stream.active) {
					GodotRuntime.print('Stream is not active, stopping');
					GodotCamera.api.stop(cameraId);
					return;
				}

				if (video.readyState === video.HAVE_ENOUGH_DATA) {
					const _width = video.videoWidth;
					const _height = video.videoHeight;
					const currentVideoTime = video.currentTime;
					const hasNewVideoFrame = !Number.isFinite(currentVideoTime)
						|| currentVideoTime !== currentCamera.lastCapturedVideoTime;

					if (hasNewVideoFrame) {
						currentCamera.lastCapturedVideoTime = Number.isFinite(currentVideoTime)
							? currentVideoTime
							: null;

						// Ensure canvas matches current video dimensions.
						if (!currentCamera.canvas) {
							if (typeof OffscreenCanvas !== 'undefined') {
								currentCamera.canvas = new OffscreenCanvas(_width, _height);
							} else {
								currentCamera.canvas = document.createElement('canvas');
								currentCamera.canvas.style.display = 'none';
								document.body.appendChild(currentCamera.canvas);
							}
						}

						if (currentCamera.canvas.width !== _width || currentCamera.canvas.height !== _height) {
							currentCamera.canvas.width = _width;
							currentCamera.canvas.height = _height;
							currentCamera.canvasContext = null;
						}

						if (!currentCamera.canvasContext) {
							currentCamera.canvasContext = currentCamera.canvas.getContext('2d', { willReadFrequently: true });
						}

						try {
							currentCamera.canvasContext.drawImage(video, 0, 0, _width, _height);
							const imageData = currentCamera.canvasContext.getImageData(0, 0, _width, _height);
							const pixelData = imageData.data;
							const pixelDataLength = pixelData.length;

							GodotCamera._heapCopyPixelData(pixelData);
							GodotCamera.releaseImageDataStorage(pixelData);

							GodotCamera.sendGetPixelDataCallback(
								callback,
								context,
								GodotCamera._cachedDataPtr,
								pixelDataLength,
								_width,
								_height,
								currentCamera.facingMode,
								null
							);
						} catch (error) {
							GodotCamera.sendGetPixelDataCallback(callback, context, 0, 0, 0, 0, 0, error.message);

							if (error.name === 'SecurityError' || error.name === 'NotAllowedError') {
								GodotRuntime.print('Security error, stopping stream:', error);
								GodotCamera.api.stop(cameraId);
								deniedCallback(context);
							}
							return;
						}
					}
				}

				currentCamera.captureTimerId = setTimeout(captureFrame, currentCamera.captureIntervalMs);
			};

			captureFrame();
		},

		/**
		 * Sets up Web Worker-based Canvas 2D frame capture.
		 * Offloads drawImage and getImageData to a worker thread.
		 * @param {CameraResource} camera Camera resource
		 * @param {string} cameraId Camera identifier
		 * @param {Function} callback Callback function for frame data
		 * @param {number} context Context value to pass to callback
		 * @param {Function} deniedCallback Callback for permission denied
		 * @returns {void}
		 */
		setupCanvas2DWorkerCapture: function (camera, cameraId, callback, context, deniedCallback) {
			camera.useWebCodecsWorker = false;
			camera.useWebCodecs = false;
			camera.useWorker = true;
			// A processing error can fall back on the same worker: its script supports both paths.
			if (!camera.worker) {
				const workerUrl = this.getWorkerBlobUrl();
				if (!workerUrl) {
					GodotRuntime.print('Failed to create worker, falling back to main thread Canvas 2D');
					camera.useWorker = false;
					this.setupCanvas2DCapture(camera, cameraId, callback, context, deniedCallback);
					return;
				}
				try {
					camera.worker = new Worker(workerUrl);
				} catch (e) {
					GodotRuntime.print('Failed to create worker:', e.message);
					camera.useWorker = false;
					this.setupCanvas2DCapture(camera, cameraId, callback, context, deniedCallback);
					return;
				}
			}
			camera.workerFrameInFlight = false;
			const worker = camera.worker;
			const isCurrent = () => GodotCamera.cameras.get(cameraId) === camera
				&& camera.worker === worker && camera.useWorker;

			// Handle messages from worker.
			worker.onmessage = (event) => {
				const type = event.data['type'];
				if (!isCurrent()) {
					GodotCamera.returnWorkerFrameBuffer(event.data, worker);
					return;
				}

				switch (type) {
				case 'frameData':
					try {
						GodotCamera.handleWorkerFrameData(event.data, callback, context, worker);
					} finally {
						if (isCurrent()) {
							camera.workerFrameInFlight = false;
						}
					}
					break;

				case 'frameSkipped':
					// Transient: capture is stopping, or the buffer pool was momentarily
					// empty. No pixel data this round, so just release the single-flight
					// gate and let the loop issue the next frame.
					camera.workerFrameInFlight = false;
					break;

				case 'error':
					GodotRuntime.print('Worker error:', event.data['message']);
					camera.workerFrameInFlight = false;
					// Fall back to main thread on error.
					camera.useWorker = false;
					GodotCamera.stopWorker(camera);
					GodotCamera.setupCanvas2DCapture(camera, cameraId, callback, context, deniedCallback);
					break;

				default:
					break;
				}
			};

			worker.onerror = (error) => {
				if (!isCurrent()) {
					return;
				}
				GodotRuntime.print('Worker error event:', error.message);
				camera.workerFrameInFlight = false;
				camera.useWorker = false;
				GodotCamera.stopWorker(camera);
				GodotCamera.setupCanvas2DCapture(camera, cameraId, callback, context, deniedCallback);
			};

			// Initialize the worker with default dimensions (will be updated per frame).
			worker.postMessage({
				'type': 'init',
				'data': { 'width': camera.video.videoWidth || 640, 'height': camera.video.videoHeight || 480 },
			});

			// Start the frame capture loop.
			const captureFrame = () => {
				const cameras = GodotCamera.cameras;
				const currentCamera = cameras.get(cameraId);
				if (!isCurrent()) {
					return;
				}

				const { video, stream } = currentCamera;

				if (!stream || !stream.active) {
					GodotRuntime.print('Stream is not active, stopping');
					GodotCamera.api.stop(cameraId);
					return;
				}

				if (video.readyState === video.HAVE_ENOUGH_DATA) {
					if (!currentCamera.workerFrameInFlight) {
						currentCamera.workerFrameInFlight = true;
						try {
							// Create ImageBitmap from video (can be transferred to worker).
							createImageBitmap(video).then((imageBitmap) => {
								const cam = cameras.get(cameraId);
								if (!isCurrent()) {
									imageBitmap.close();
									return;
								}

								try {
									worker.postMessage(
										{
											'type': 'frame',
											'data': {
												'imageBitmap': imageBitmap,
												'facingMode': cam.facingMode,
											},
										},
										[imageBitmap]
									);
								} catch (postMessageError) {
									cam.workerFrameInFlight = false;
									imageBitmap.close();
									GodotRuntime.print('Failed to post ImageBitmap to worker:', postMessageError.message || postMessageError);
								}
							}).catch((e) => {
								const cam = cameras.get(cameraId);
								if (isCurrent()) {
									cam.workerFrameInFlight = false;
								}
								GodotRuntime.print('createImageBitmap error:', e.message);
							});
						} catch (error) {
							currentCamera.workerFrameInFlight = false;
							GodotCamera.sendGetPixelDataCallback(callback, context, 0, 0, 0, 0, 0, error.message);

							if (error.name === 'SecurityError' || error.name === 'NotAllowedError') {
								GodotRuntime.print('Security error, stopping stream:', error);
								GodotCamera.api.stop(cameraId);
								deniedCallback(context);
							}
							return;
						}
					}
				}

				currentCamera.animationFrameId = requestAnimationFrame(captureFrame);
			};

			camera.animationFrameId = requestAnimationFrame(captureFrame);
		},

		/**
		 * Cleans up resources for a specific camera.
		 * @param {CameraResource} camera Camera resource to cleanup
		 * @returns {void}
		 */
		cleanupCamera: function (camera) {
			camera.workerFrameInFlight = false;
			// Clean up Web Worker resources.
			GodotCamera.stopWorker(camera);

			// Clean up WebCodecs resources.
			if (camera.frameReader) {
				camera.frameReader.cancel().catch(() => {});
				camera.frameReader = null;
			}
			if (camera.trackProcessor) {
				camera.trackProcessor = null;
			}

			if (camera.animationFrameId) {
				cancelAnimationFrame(camera.animationFrameId);
			}
			if (camera.captureTimerId) {
				clearTimeout(camera.captureTimerId);
			}

			if (camera.stream) {
				camera.stream.getTracks().forEach((track) => track.stop());
			}

			if (camera.video) {
				// Release the media resource before removal - DOM garbage collection of the
				// node does not guarantee prompt teardown of the underlying decoder.
				camera.video.pause();
				camera.video.srcObject = null;
				camera.video.load();
				if (camera.video.parentNode) {
					camera.video.parentNode.removeChild(camera.video);
				}
			}

			if (camera.canvas && camera.canvas instanceof HTMLCanvasElement && camera.canvas.parentNode) {
				camera.canvas.parentNode.removeChild(camera.canvas);
			}

			if (camera.permissionListener && camera.permissionStatus) {
				camera.permissionStatus.removeEventListener('change', camera.permissionListener);
				camera.permissionListener = null;
				camera.permissionStatus = null;
			}

			// Null out references to help GC.
			camera.animationFrameId = null;
			camera.captureTimerId = null;
			camera.lastCapturedVideoTime = null;
			camera.canvasContext = null;
			camera.stream = null;
			camera.video = null;
			camera.canvas = null;
			camera.useWebCodecsWorker = false;
			camera.useWebCodecs = false;
			camera.useWorker = false;
			camera.bufferPool = [];
			camera.bufferPoolSize = 0;
		},

		api: {
			/**
			 * Gets list of available cameras.
			 * Calls callback with JSON containing array of camera info.
			 * @param {number} context Context value to pass to callback
			 * @param {number} callbackPtr1 Pointer to callback function
			 * @param {number} callbackPtr2 Pointer to callback function
			 * @returns {Promise<void>}
			 */
			getCameras: async function (context, callbackPtr1, callbackPtr2) {
				const callback = GodotRuntime.get_func(callbackPtr2);
				// These keys cross the JavaScript/C++ boundary as JSON and must remain
				// stable when Closure's advanced property renaming is enabled.
				const result = { 'error': null, 'cameras': null };

				try {
					// Request camera access permission first.
					const initialStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
					initialStream.getTracks().forEach((track) => track.stop());

					const devices = await navigator.mediaDevices.enumerateDevices();
					const videoDevices = devices.filter((device) => device.kind === 'videoinput');

					// Get capabilities for each camera device.
					// Use InputDeviceInfo.getCapabilities() when available (Chrome/Edge 109+)
					// to avoid opening a stream per device (which causes LED flicker and is slow).
					// Fall back to default capabilities on browsers without support (Firefox, Safari).
					result['cameras'] = videoDevices.map((device, index) => {
						let formats;
						if (typeof device.getCapabilities === 'function') {
							const capabilities = device.getCapabilities();
							formats = GodotCamera.getSupportedFormats(capabilities);
						} else {
							formats = GodotCamera.getSupportedFormats(GodotCamera.defaultMinimumCapabilities);
						}

						return {
							'index': index,
							'id': device.deviceId,
							'label': device.label || `Camera ${index}`,
							'formats': formats,
						};
					});
				} catch (error) {
					result['error'] = error.message;
				}

				GodotCamera.sendCamerasCallbackResult(callback, callbackPtr1, context, result);
			},

			/**
			 * Starts capturing pixel data from camera.
			 * Continuously calls callback with pixel data.
			 * @param {number} context Context value to pass to callback
			 * @param {string|null} deviceId Camera device ID
			 * @param {number} width Desired capture width
			 * @param {number} height Desired capture height
			 * @param {number} callbackPtr Pointer to callback function
			 * @param {number} deniedCallbackPtr Pointer to callback function
			 * @returns {Promise<void>}
			 */
			getPixelData: async function (context, deviceId, width, height, callbackPtr, deniedCallbackPtr) {
				const callback = GodotRuntime.get_func(callbackPtr);
				const deniedCallback = GodotRuntime.get_func(deniedCallbackPtr);
				const cameraId = deviceId || 'default';

				const cameras = GodotCamera.cameras;
				let camera = cameras.get(cameraId);
				if (!camera) {
					camera = {
						video: null,
						canvas: null,
						canvasContext: null,
						stream: null,
						animationFrameId: null,
						captureTimerId: null,
						lastCapturedVideoTime: null,
						permissionListener: null,
						permissionStatus: null,
						trackProcessor: null,
						frameReader: null,
						worker: null,
						useWebCodecsWorker: false,
						useWebCodecs: false,
						useWorker: false,
						workerFrameInFlight: false,
						facingMode: 0,
						startGeneration: 0,
						bufferPool: [],
						bufferPoolSize: 0,
					};
					cameras.set(cameraId, camera);
				}

				if (camera.stream) {
					return;
				}

				camera.startGeneration += 1;
				const startGeneration = camera.startGeneration;
				const isCurrentStart = () => GodotCamera.isCurrentCameraStart(cameras, cameraId, camera, startGeneration);

				// Tracked locally (not yet on `camera`) so the catch block below can release
				// exactly what this attempt created, however far it got.
				let video = null;
				let stream = null;
				let permissionStatus = null;
				let permissionListener = null;

				try {
					// Create video element (needed for Canvas 2D fallback).
					video = document.createElement('video');
					video.style.display = 'none';
					video.autoplay = true;
					// Keep the DOM property quoted so Closure does not rename it. iOS Safari
					// requires playsInline for continuous hidden getUserMedia video frames.
					video['playsInline'] = true;
					document.body.appendChild(video);

					const constraints = {
						video: {
							deviceId: deviceId ? { exact: deviceId } : undefined,
							width: { ideal: width },
							height: { ideal: height },
						},
					};
					// A stuck permission prompt or OS-level camera arbitration can otherwise
					// leave this awaiting forever with no recovery. The timeout is generous so
					// a slow-but-legitimate human response to the permission prompt is not
					// mistaken for a hang.
					stream = await GodotCamera.getUserMediaWithTimeout(
						constraints,
						GodotCamera.GET_USER_MEDIA_TIMEOUT_MS,
						'Camera start timed out while waiting for getUserMedia().'
					);
					if (!isCurrentStart()) {
						GodotCamera.releasePendingCameraStart({ video, stream });
						return;
					}

					GodotCamera.commitCameraStartResources(camera, { video, stream });

					const [videoTrack] = stream.getVideoTracks();
					videoTrack.addEventListener('ended', () => {
						if (!isCurrentStart()) {
							return;
						}
						GodotCamera.api.stop(cameraId);
					});

					const permission = await GodotCamera.queryCameraPermission(cameraId, context, deniedCallback);
					permissionStatus = permission.permissionStatus;
					permissionListener = permission.permissionListener;
					if (!isCurrentStart()) {
						GodotCamera.releasePendingCameraStart({ video, stream, permissionStatus, permissionListener });
						return;
					}
					if (permissionStatus && permissionListener) {
						GodotCamera.commitCameraStartResources(camera, { permissionStatus, permissionListener });
					}

					video.srcObject = stream;
					// The stream is already live by this point, so play() should resolve almost
					// immediately; a much shorter timeout than getUserMedia's is appropriate.
					await GodotCamera.waitWithTimeout(
						video.play(),
						GodotCamera.VIDEO_PLAY_TIMEOUT_MS,
						'Camera start timed out while waiting for video.play().'
					);
					if (!isCurrentStart()) {
						GodotCamera.releasePendingCameraStart({ video, stream, permissionStatus, permissionListener });
						return;
					}

					GodotCamera.startCameraCapture(camera, cameraId, callback, context, deniedCallback);
				} catch (error) {
					// Clean up whatever was committed to `camera` plus whatever is still only
					// local, so a thrown/timed-out getUserMedia()/play() never leaves an
					// orphaned hidden <video> element or open camera track behind.
					GodotCamera.discardCamera(cameraId, camera);
					GodotCamera.releasePendingCameraStart({ video, stream, permissionStatus, permissionListener });
					GodotCamera.sendGetPixelDataCallback(callback, context, 0, 0, 0, 0, 0, error.message);
					if (error && (error.name === 'SecurityError' || error.name === 'NotAllowedError')) {
						deniedCallback(context);
					}
				}
			},

			/**
			 * Stops camera stream(s).
			 * @param {string|null} deviceId Device ID to stop, or null to stop all
			 * @returns {void}
			 */
			stop: function (deviceId) {
				const cameras = GodotCamera.cameras;

				if (deviceId && cameras.has(deviceId)) {
					const camera = cameras.get(deviceId);
					if (camera) {
						GodotCamera.cleanupCamera(camera);
					}
					cameras.delete(deviceId);
				} else {
					cameras.forEach((camera) => {
						if (camera) {
							GodotCamera.cleanupCamera(camera);
						}
					});
					cameras.clear();
				}
			},
		},
	},

	/**
	 * Native binding for getting list of cameras.
	 * @param {number} context Context value to pass to callback
	 * @param {number} callbackPtr1 Pointer to callback function
	 * @param {number} callbackPtr2 Pointer to callback function
	 * @returns {Promise<void>}
	 */
	godot_js_camera_get_cameras: function (context, callbackPtr1, callbackPtr2) {
		return GodotCamera.api.getCameras(context, callbackPtr1, callbackPtr2);
	},

	/**
	 * Native binding for getting pixel data from camera.
	 * @param {number} context Context value to pass to callback
	 * @param {number} deviceIdPtr Pointer to device ID string
	 * @param {number} width Desired capture width
	 * @param {number} height Desired capture height
	 * @param {number} callbackPtr Pointer to callback function
	 * @param {number} deniedCallbackPtr Pointer to denied callback function
	 * @returns {*}
	 */
	godot_js_camera_get_pixel_data: function (context, deviceIdPtr, width, height, callbackPtr, deniedCallbackPtr) {
		const deviceId = deviceIdPtr ? GodotRuntime.parseString(deviceIdPtr) : undefined;
		return GodotCamera.api.getPixelData(context, deviceId, width, height, callbackPtr, deniedCallbackPtr);
	},

	/**
	 * Native binding for stopping camera stream.
	 * @param {number} deviceIdPtr Pointer to device ID string
	 * @returns {void}
	 */
	godot_js_camera_stop_stream: function (deviceIdPtr) {
		const deviceId = deviceIdPtr ? GodotRuntime.parseString(deviceIdPtr) : undefined;
		GodotCamera.api.stop(deviceId);
	},
};

autoAddDeps(GodotCamera, '$GodotCamera');
mergeInto(LibraryManager.library, GodotCamera);
