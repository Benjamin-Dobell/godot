/**************************************************************************/
/*  main.cpp                                                              */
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

#include <assert.h>
#include <emscripten/emscripten.h>
#include <pthread.h>
#include <stdint.h>

extern "C" uintptr_t engine_get_callback();
extern "C" int extension_invoke(uintptr_t callback, int value);
extern "C" uintptr_t extension_own_address();

extern "C" EMSCRIPTEN_KEEPALIVE uintptr_t fixture_pointer() {
	return engine_get_callback();
}

extern "C" EMSCRIPTEN_KEEPALIVE int fixture_invoke(uintptr_t pointer, int value) {
	return extension_invoke(pointer, value);
}

extern "C" EMSCRIPTEN_KEEPALIVE uintptr_t fixture_extension_pointer() {
	return extension_own_address();
}

// EM_JS bodies are JavaScript; C++ formatting splits === and => into invalid tokens.
// clang-format off
EM_JS(void, exercise_case, (int mode, int phase), {
	const pointer = Module['_fixture_pointer']();
	const extensionPointer = Module['_fixture_extension_pointer']();
	const coldBefore = wasmTable.get(pointer) === null;
	const extensionColdBefore = wasmTable.get(extensionPointer) === null;
	let result = null;
	let error = null;
	let errorName = null;
	let errorStack = null;
	try {
		result = Module['_fixture_invoke'](pointer, 1);
	} catch (caught) {
		error = String(caught);
		errorName = caught.constructor.name;
		errorStack = caught.stack;
	}
	const coldAfter = wasmTable.get(pointer) === null;
	console.log('MIXED_REPORT ' + JSON.stringify({
		'mode' : mode,
		'phase' : phase,
		'isPthread' : ENVIRONMENT_IS_PTHREAD,
		'pointer' : pointer,
		'coldBefore' : coldBefore,
		'coldAfter' : coldAfter,
		'extensionPointer' : extensionPointer,
		'extensionColdBefore' : extensionColdBefore,
		'result' : result,
		'error' : error,
		'errorName' : errorName,
		'errorStack' : errorStack,
		'stats' : typeof Module['breakaLazyTableStats'] === 'function' ? Module['breakaLazyTableStats']() : null,
	}));
});

EM_JS(void, stop_workers, (), {
	PThread.terminateAllThreads();
});
// clang-format on

static void *worker(void *argument) {
	exercise_case(static_cast<int>(reinterpret_cast<uintptr_t>(argument)), 1);
	return reinterpret_cast<void *>(448);
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_run_main_case(int mode) {
	exercise_case(mode, 0);
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_run_worker_case(int mode) {
	pthread_t thread;
	assert(pthread_create(&thread, nullptr, worker, reinterpret_cast<void *>(static_cast<uintptr_t>(mode))) == 0);
	void *result;
	assert(pthread_join(thread, &result) == 0);
	assert(result == reinterpret_cast<void *>(448));
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_stop() {
	stop_workers();
}
