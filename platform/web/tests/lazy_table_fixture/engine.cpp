/**************************************************************************/
/*  engine.cpp                                                            */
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

#include <emscripten/emscripten.h>
#include <stdint.h>

using Callback = int (*)(int);

// The harness binds internal references locally (-Bsymbolic), matching the
// engine's local function addresses. Other modules still resolve GOT.func.
#define FIXTURE_EXPORT EMSCRIPTEN_KEEPALIVE __attribute__((visibility("default")))

extern "C" {

FIXTURE_EXPORT int engine_work(int value) {
	return value + 100;
}
FIXTURE_EXPORT int engine_main_only(int value) {
	return value + 200;
}
FIXTURE_EXPORT int engine_worker_only(int value) {
	return value + 300;
}
FIXTURE_EXPORT int engine_never(int value) {
	return value + 400;
}
FIXTURE_EXPORT int engine_shared_only(int value) {
	return value + 500;
}
EMSCRIPTEN_KEEPALIVE int engine_start_target(int value) {
	return value + 11;
}
EMSCRIPTEN_KEEPALIVE __attribute__((noinline)) int engine_call(uintptr_t callback, int value) {
	return reinterpret_cast<Callback>(callback)(value);
}

// The harness installs this compiled function as an original Wasm start function.
// Its indirect call therefore runs before Emscripten initializes TLS or malloc.
EMSCRIPTEN_KEEPALIVE int engine_start_result;
EMSCRIPTEN_KEEPALIVE void fixture_original_start() {
	engine_start_result = engine_call(reinterpret_cast<uintptr_t>(engine_start_target), 9);
}

EMSCRIPTEN_KEEPALIVE uintptr_t engine_address() {
	return reinterpret_cast<uintptr_t>(engine_work);
}
EMSCRIPTEN_KEEPALIVE uintptr_t engine_main_address() {
	return reinterpret_cast<uintptr_t>(engine_main_only);
}
EMSCRIPTEN_KEEPALIVE uintptr_t engine_worker_address() {
	return reinterpret_cast<uintptr_t>(engine_worker_only);
}
EMSCRIPTEN_KEEPALIVE uintptr_t engine_never_address() {
	return reinterpret_cast<uintptr_t>(engine_never);
}
EMSCRIPTEN_KEEPALIVE uintptr_t engine_shared_address() {
	return reinterpret_cast<uintptr_t>(engine_shared_only);
}
EMSCRIPTEN_KEEPALIVE int engine_start_value() {
	return engine_start_result;
}
}
