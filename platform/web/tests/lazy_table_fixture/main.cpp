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
#include <dlfcn.h>
#include <emscripten/emscripten.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern "C" {
uintptr_t engine_address();
uintptr_t engine_main_address();
uintptr_t engine_worker_address();
uintptr_t engine_never_address();
uintptr_t engine_shared_address();
int engine_start_value();
int engine_call(uintptr_t, int);
uintptr_t extension_address();
uintptr_t extension_engine_address();
int extension_call(uintptr_t, int);
}

// EM_JS bodies are JavaScript; C++ formatting splits === and => into invalid tokens.
// clang-format off
EM_JS(int, fixture_raw_null, (uintptr_t index), {
	return wasmTable.get(index) === null;
});

EM_JS(int, fixture_helper_call, (uintptr_t index, int value), {
	return getWasmTableEntry(index)(value);
});

EM_JS(uintptr_t, fixture_add_callback, (), {
	return addFunction((value) => value + 3000, 'ii');
});

EM_JS(void, fixture_remove_callback, (uintptr_t index), {
	removeFunction(index);
});

EM_JS(int, fixture_table_length, (), {
	return wasmTable.length;
});

EM_JS(void, fixture_report, (int generation, uintptr_t engine, uintptr_t got, uintptr_t symbol, uintptr_t main_only, uintptr_t worker_only, uintptr_t never, uintptr_t extension, int main_before, int worker_before, int dynamic_index), {
	globalThis.breakaFixtureVisits = (globalThis.breakaFixtureVisits || 0) + 1;
	const stats = Module['breakaLazyTableStats']();
	console.log('LAZY_REPORT ' + JSON.stringify({
		'generation' : generation,
		'visit' : globalThis.breakaFixtureVisits,
		'engine' : engine,
		'got' : got,
		'symbol' : symbol,
		'mainOnly' : main_only,
		'workerOnly' : worker_only,
		'never' : never,
		'extension' : extension,
		'mainBefore' : !!main_before,
		'workerBefore' : !!worker_before,
		'mainNull' : wasmTable.get(main_only) === null,
		'workerNull' : wasmTable.get(worker_only) === null,
		'neverNull' : wasmTable.get(never) === null,
		'slotZeroNull' : wasmTable.get(0) === null,
		'dynamicIndex' : dynamic_index,
		'tableLength' : wasmTable.length,
		'stats' : stats,
	}));
});

EM_JS(void, fixture_poison_and_read, (uintptr_t index), {
	wasmTable.set(index, null);
	// Invalidate the Emscripten mirror so this tests the helper's null assertion.
	wasmTableMirror[index] = null;
	getWasmTableEntry(index);
});

EM_JS(void, fixture_after_report, (), {
	console.log('LAZY_MAIN_AFTER ' + JSON.stringify(Module['breakaLazyTableStats']()));
});

EM_JS(void, fixture_terminate, (), {
	PThread.terminateAllThreads();
});

EM_JS(uintptr_t, fixture_probe_future_slot, (), {
	const index = wasmTable.length;
	let caught = false;
	try {
		getWasmTableEntry(index);
	} catch (error) {
		if (!(error instanceof RangeError)) {
			throw error;
		}
		caught = true;
	}
	if (!caught) {
		throw new Error('out-of-bounds table lookup must throw RangeError');
	}
	return index;
});

EM_JS(void, fixture_late_report, (uintptr_t future, uintptr_t index), {
	console.log('LAZY_LATE_MODULE ' + JSON.stringify({
		'future' : future,
		'index' : index,
		'stats' : Module['breakaLazyTableStats'](),
	}));
});
// clang-format on

static uintptr_t shared_engine_pointer;
static thread_local int fixture_tls_visits;

static void verify(int generation) {
	assert(++fixture_tls_visits == 1);
	uintptr_t engine = engine_address();
	uintptr_t main_only = engine_main_address();
	uintptr_t worker_only = engine_worker_address();
	uintptr_t never = engine_never_address();
	uintptr_t got = extension_engine_address();
	int table_before_dlsym = fixture_table_length();
	uintptr_t symbol = reinterpret_cast<uintptr_t>(dlsym(RTLD_DEFAULT, "engine_work"));
	assert(engine != 0 && engine == got && got == symbol);
	assert(table_before_dlsym == fixture_table_length());
	assert(engine_start_value() == 20);
	int main_before = fixture_raw_null(main_only);
	int worker_before = fixture_raw_null(worker_only);
	assert(fixture_raw_null(never));
	if (generation == 0) {
		assert(main_before && worker_before);
		shared_engine_pointer = engine_shared_address();
		assert(fixture_raw_null(shared_engine_pointer));
		assert(engine_call(main_only, 7) == 207);
	} else {
		assert(main_before);
		assert(worker_before == (generation == 1));
		// The main C++ code wrote this pointer into shared linear memory. This
		// pthread calls it in its own module/table instance at the same address.
		assert(shared_engine_pointer == engine_shared_address());
		assert(engine_call(shared_engine_pointer, 6) == 506);
		assert(extension_call(worker_only, 7) == 307);
	}

	uintptr_t extension = extension_address();
	assert(engine_call(extension, 8) == 1008);
	assert(extension_call(engine, 9) == 109);
	assert(fixture_helper_call(engine, 10) == 110);

	uintptr_t dynamic = fixture_add_callback();
	assert(dynamic != engine && dynamic != extension);
	assert(engine_call(dynamic, 11) == 3011);
	fixture_remove_callback(dynamic);
	uintptr_t reused = fixture_add_callback();
	assert(reused == dynamic);
	assert(extension_call(reused, 12) == 3012);
	fixture_remove_callback(reused);
	fixture_report(generation, engine, got, symbol, main_only, worker_only, never, extension, main_before, worker_before, dynamic);
}

static void *worker(void *argument) {
	verify(static_cast<int>(reinterpret_cast<uintptr_t>(argument)));
	return reinterpret_cast<void *>(123);
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_run_main() {
	verify(0);
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_run_worker(int generation) {
	pthread_t thread;
	assert(generation == 1 || generation == 2);
	assert(pthread_create(&thread, nullptr, worker, reinterpret_cast<void *>(static_cast<uintptr_t>(generation))) == 0);
	void *result;
	assert(pthread_join(thread, &result) == 0);
	assert(result == reinterpret_cast<void *>(123));
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_assert_debug_null() {
	fixture_poison_and_read(engine_address());
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_finish_main() {
	// Worker fills must not publish bits into the main instance's bitmap. A
	// mistaken shared bit would skip the fill here and trap on the null slot.
	assert(fixture_raw_null(engine_worker_address()));
	assert(fixture_raw_null(shared_engine_pointer));
	assert(engine_call(engine_worker_address(), 13) == 313);
	assert(engine_call(shared_engine_pointer, 14) == 514);
	fixture_after_report();
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_terminate_workers() {
	fixture_terminate();
}

extern "C" EMSCRIPTEN_KEEPALIVE void fixture_load_late() {
	// A caught invalid lookup must not set a bit for this still-unallocated
	// index. dlopen then puts a genuine lazy entry at exactly that index.
	uintptr_t future = fixture_probe_future_slot();
	void *handle = dlopen("late.wasm", RTLD_NOW | RTLD_GLOBAL);
	assert(handle != nullptr);
	uintptr_t index = reinterpret_cast<uintptr_t>(dlsym(handle, "late_work"));
	assert(index == future);
	assert(fixture_raw_null(index));
	assert(engine_call(index, 21) == 6021);
	assert(extension_call(index, 22) == 6022);
	fixture_late_report(future, index);
}
