/**************************************************************************/
/*  library_godot_audio_threads.js                                        */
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

/* global GodotAudioWorklet, PThread, _godot_audio_worklet_ring_listen, _pthread_self */

/**
 * The part of the AudioWorklet driver that needs Emscripten's pthread runtime, linked only in
 * builds with threads: the mix thread hands the buffers it shares with the processor to the
 * main thread, which starts the processor with them.
 */
const GodotAudioWorkletThreads = {
	// Runs on the main thread for the mix thread `p_thread`, which waits for it.
	godot_audio_worklet_ring_listen__proxy: 'sync',
	godot_audio_worklet_ring_listen__sig: 'ip',
	godot_audio_worklet_ring_listen__deps: ['$PThread', '$GodotAudioWorklet', '$GodotRuntime'],
	godot_audio_worklet_ring_listen: function (p_thread) {
		const worker = PThread.pthreads[p_thread];
		if (!worker) {
			GodotRuntime.error('AudioDriverWorklet: no Worker hosts the mix thread', p_thread);
			return 1;
		}
		GodotAudioWorklet.listen_for_ring(worker);
		return 0;
	},

	// Runs on the mix thread.
	godot_audio_worklet_ring_create__deps: ['$GodotAudioWorklet', 'godot_audio_worklet_ring_listen', 'pthread_self'],
	godot_audio_worklet_ring_create__sig: 'vii',
	godot_audio_worklet_ring_create: function (p_in_size, p_out_size) {
		const ring = GodotAudioWorklet.ring_create(p_in_size, p_out_size);
		// Buffers backed by shared memory cannot be passed through a proxied call, so they are
		// posted to the main thread in a message of the engine's own. The main thread listens
		// for it on this thread's Worker before it is posted (this call waits for that), and
		// Emscripten's handler there ignores it: it has no `cmd`. The key is quoted so that
		// Closure keeps it.
		if (_godot_audio_worklet_ring_listen(_pthread_self()) !== 0) {
			return;
		}
		postMessage({
			'godotAudioWorkletRing': [ring.in_buffer, ring.out_buffer, ring.state],
		});
	},
};

mergeInto(LibraryManager.library, GodotAudioWorkletThreads);
