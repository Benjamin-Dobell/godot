/**************************************************************************/
/*  lazy_function_table.cpp                                               */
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

#include "lazy_function_table.h"

#include <emscripten/emscripten.h>
#include <stdlib.h>

extern "C" void __breaka_lazy_fill(uint32_t p_index);

// The compiler pass supplies the calling module's per-instance bitmap. Ordinary
// C++ globals and TLS cannot express that ownership during module starts.
// Its shared Wasm wrapper handles bootstrap without entering C++ until the bitmap
// is nonzero, which is only published after Emscripten initializes stack and TLS.
extern "C" EMSCRIPTEN_KEEPALIVE uint32_t __breaka_lazy_ensure(uint32_t p_index, uintptr_t p_bitmap) {
	if (p_index < GODOT_WEB_LAZY_TABLE_BITS) {
		const uint8_t *bitmap = reinterpret_cast<const uint8_t *>(p_bitmap);
		const uint32_t byte_index = p_index / GODOT_WEB_LAZY_TABLE_BITS_PER_BYTE;
		const uint32_t bit_index = p_index % GODOT_WEB_LAZY_TABLE_BITS_PER_BYTE;
		if ((bitmap[byte_index] & (1U << bit_index)) == 0) {
			__breaka_lazy_fill(p_index);
		}
	}
	// The original indirect call retains responsibility for trapping invalid/null
	// targets. Valid function pointers preserve their original numeric identity.
	return p_index;
}

// The JS registry is per Worker/Wasm-instance, as is its table. A C thread_local
// registry would be unsafe: module starts run before pthread stack/TLS setup,
// and a reused Worker receives fresh TLS while retaining its instances/table.
// JS registration and filling therefore work without entering C during starts.
// Only after the main module's TLS initializer returns may JS call this helper.
// Each Worker retains this allocation for its instance lifetime, including when
// it returns to the pthread pool. A pthread TLS destructor must never free it.
extern "C" EMSCRIPTEN_KEEPALIVE uintptr_t __breaka_lazy_allocate_bitmap() {
	return reinterpret_cast<uintptr_t>(calloc(GODOT_WEB_LAZY_TABLE_BITS / GODOT_WEB_LAZY_TABLE_BITS_PER_BYTE, 1));
}

extern "C" EMSCRIPTEN_KEEPALIVE uint32_t __breaka_lazy_bitmap_bits() {
	return GODOT_WEB_LAZY_TABLE_BITS;
}
