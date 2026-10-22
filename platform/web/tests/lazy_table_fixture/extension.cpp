/**************************************************************************/
/*  extension.cpp                                                         */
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

extern "C" {

int engine_work(int value);

EMSCRIPTEN_KEEPALIVE int extension_work(int value) {
	return value + 1000;
}
EMSCRIPTEN_KEEPALIVE uintptr_t extension_address() {
	return reinterpret_cast<uintptr_t>(extension_work);
}

// This imported address is resolved through Emscripten's GOT.func.
EMSCRIPTEN_KEEPALIVE uintptr_t extension_engine_address() {
	return reinterpret_cast<uintptr_t>(engine_work);
}
EMSCRIPTEN_KEEPALIVE int extension_call(uintptr_t callback, int value) {
	return reinterpret_cast<Callback>(callback)(value);
}
}
