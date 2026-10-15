/**************************************************************************/
/*  library_godot_webgl2.js                                               */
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

const GodotWebGL2 = {
	$GodotWebGL2__deps: ['$GL', '$GodotRuntime'],
	$GodotWebGL2__postset: 'GL.getNewId = GodotWebGL2.getNewId;',
	$GodotWebGL2: {
		// Id 0 is GL's null object, so real ids start at 1.
		FIRST_OBJECT_ID: 1,
		// A rescan for freed slots costs one pass over the table. Allowing one only after a
		// quarter of the table's size in allocations since the last (and at least this many, so
		// small tables do not rescan on every allocation) keeps allocation amortized constant;
		// a table whose freed slots are reused settles within about a third above its peak use.
		RESCAN_ALLOCATION_SHIFT: 2,
		MINIMUM_ALLOCATIONS_BEFORE_RESCAN: 64,

		/**
		 * Replaces Emscripten's `GL.getNewId` (src/lib/libwebgl.js, 4.0.19).
		 *
		 * Emscripten hands out ids from one counter shared by every kind of GL object, never
		 * reuses an id, and pads each object table with nulls up to the id it hands out, on
		 * the stated assumption that "creation is fairly rare". The renderer creates and
		 * deletes about nine sync objects every frame and roughly 100,000 buffers and vertex
		 * arrays during a level load, so every table in use grew by 8 bytes for each GL
		 * object of any kind ever created: about 80 MB an hour with a game idle.
		 *
		 * Each table gets its own ids here and the slots that deletion clears are reused, as
		 * native GL drivers reuse names. Emscripten's delete functions already null the slot
		 * (`GL.buffers[id] = null`, and the same for every other kind), which is all this
		 * needs. `GL.counter` is kept above every id handed out because `glGetProgramiv`
		 * rejects ids at or beyond it.
		 *
		 * @param {Array} table The GL object table to allocate from
		 * @returns {number} A free id in that table
		 */
		getNewId: function (table) {
			const length = table.length;
			let id = table.godotNextId || GodotWebGL2.FIRST_OBJECT_ID;
			table.godotAllocationsSinceRescan = (table.godotAllocationsSinceRescan || 0) + 1;
			// Take the first cleared slot at or after the last one handed out.
			while (id < length && table[id] != null) {
				id++;
			}
			if (id >= length) {
				// Nothing free ahead: look for slots freed behind, if enough allocations have
				// paid for the pass.
				const rescanAfter = (length >> GodotWebGL2.RESCAN_ALLOCATION_SHIFT)
					+ GodotWebGL2.MINIMUM_ALLOCATIONS_BEFORE_RESCAN;
				if (table.godotAllocationsSinceRescan > rescanAfter) {
					table.godotAllocationsSinceRescan = 0;
					id = GodotWebGL2.FIRST_OBJECT_ID;
					while (id < length && table[id] != null) {
						id++;
					}
				}
				// Still nothing: append.
				if (id >= length) {
					id = length > GodotWebGL2.FIRST_OBJECT_ID ? length : GodotWebGL2.FIRST_OBJECT_ID;
				}
			}
			table.godotNextId = id + 1;
			if (id >= GL.counter) {
				GL.counter = id + 1;
			}
			return id;
		},
	},

	// This is implemented as "glGetBufferSubData" in new emscripten versions.
	// Since we have to support older (pre 2.0.17) emscripten versions, we add this wrapper function instead.
	godot_webgl2_glGetBufferSubData__proxy: 'sync',
	godot_webgl2_glGetBufferSubData__sig: 'vippp',
	godot_webgl2_glGetBufferSubData__deps: ['$GL', 'emscripten_webgl_get_current_context'],
	godot_webgl2_glGetBufferSubData: function (target, offset, size, data) {
		const gl_context_handle = _emscripten_webgl_get_current_context();
		const gl = GL.getContext(gl_context_handle);
		if (gl) {
			gl.GLctx['getBufferSubData'](target, offset, HEAPU8, data, size);
		}
	},

	godot_webgl2_glFramebufferTextureMultiviewOVR__deps: ['emscripten_webgl_get_current_context'],
	godot_webgl2_glFramebufferTextureMultiviewOVR__proxy: 'sync',
	godot_webgl2_glFramebufferTextureMultiviewOVR__sig: 'viiiiii',
	godot_webgl2_glFramebufferTextureMultiviewOVR: function (target, attachment, texture, level, base_view_index, num_views) {
		const context = GL.currentContext;
		if (typeof context.multiviewExt === 'undefined') {
			const /** OVR_multiview2 */ ext = context.GLctx.getExtension('OVR_multiview2');
			if (!ext) {
				GodotRuntime.error('Trying to call glFramebufferTextureMultiviewOVR() without the OVR_multiview2 extension');
				return;
			}
			context.multiviewExt = ext;
		}
		const /** OVR_multiview2 */ ext = context.multiviewExt;
		ext.framebufferTextureMultiviewOVR(target, attachment, GL.textures[texture], level, base_view_index, num_views);
	},

	godot_webgl2_glFramebufferTextureMultisampleMultiviewOVR__deps: ['emscripten_webgl_get_current_context'],
	godot_webgl2_glFramebufferTextureMultisampleMultiviewOVR__proxy: 'sync',
	godot_webgl2_glFramebufferTextureMultisampleMultiviewOVR__sig: 'viiiiiii',
	godot_webgl2_glFramebufferTextureMultisampleMultiviewOVR: function (target, attachment, texture, level, samples, base_view_index, num_views) {
		const context = GL.currentContext;
		if (typeof context.oculusMultiviewExt === 'undefined') {
			const /** OCULUS_multiview */ ext = context.GLctx.getExtension('OCULUS_multiview');
			if (!ext) {
				GodotRuntime.error('Trying to call glFramebufferTextureMultisampleMultiviewOVR() without the OCULUS_multiview extension');
				return;
			}
			context.oculusMultiviewExt = ext;
		}
		const /** OCULUS_multiview */ ext = context.oculusMultiviewExt;
		ext.framebufferTextureMultisampleMultiviewOVR(target, attachment, GL.textures[texture], level, samples, base_view_index, num_views);
	},
};

autoAddDeps(GodotWebGL2, '$GodotWebGL2');
mergeInto(LibraryManager.library, GodotWebGL2);
