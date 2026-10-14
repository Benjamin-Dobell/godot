/**************************************************************************/
/*  web_main.cpp                                                          */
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

#include "display_server_web.h"
#include "godot_js.h"
#include "os_web.h"

#include "core/config/engine.h"
#include "core/io/resource_loader.h"
#include "core/os/main_loop.h"
#include "core/os/os.h"
#include "core/profiling/profiling.h"
#include "main/main.h"

#ifdef TOOLS_ENABLED
#include "core/io/file_access.h"
#include "editor/editor_debugger_server_messageport.h"
#include "editor/editor_node.h"
#include "scene/main/scene_tree.h"
#include "scene/main/window.h" // SceneTree only forward declares it.
#endif

#include <emscripten/emscripten.h>

#include <cstdlib>

static OS_Web *os = nullptr;
#ifndef PROXY_TO_PTHREAD_ENABLED
static uint64_t target_ticks = 0;
#endif

static bool main_started = false;
static bool shutdown_complete = false;
#if defined(THREADS_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED)
static bool main_loop_callback_running = false;
static bool page_unload_pending = false;
#endif

static DisplayServerWeb *get_web_display_server() {
	DisplayServer *display_server = DisplayServer::get_singleton();
	if (!display_server || display_server->get_name() != "web") {
		return nullptr;
	}
	return static_cast<DisplayServerWeb *>(display_server);
}

// Ends the engine, then the Emscripten runtime. Does not return.
static void exit_runtime() {
	if (main_started) {
		Main::cleanup();
		main_started = false;
	}
	int exit_code = OS_Web::get_singleton()->get_exit_code();
	delete os; // We used a normal new, so it needs a normal delete.
	os = nullptr;
	godot_cleanup_profiler();
	emscripten_force_exit(exit_code); // Exit runtime.
}

void exit_callback() {
	if (!shutdown_complete) {
		return; // Still waiting.
	}
	exit_runtime();
}

void cleanup_after_sync() {
	shutdown_complete = true;
}

#if defined(THREADS_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED)
// The browser is discarding the page (reload, navigation away, closed tab), so no main loop
// callback will run again and the exit above, which spans several of them, cannot happen.
// The engine's threads must still be ended by the engine: a thread blocked in a wait never
// returns to its worker's event loop, and a browser that cannot interrupt the wait (WebKit)
// keeps that worker, and with it the page's whole WebAssembly memory and compiled module,
// alive in its process after the page is gone. So the engine exits here, in one go, without
// the final file system sync, which could not complete anymore.
//
// With `proxy_to_pthread` the engine does not run on the thread that receives this event and
// cannot be made to exit from it in time, so the callback is not registered there.
void page_unload_callback() {
	if (main_loop_callback_running) {
		// Dispatched from inside an iteration (e.g. a script removed the frame the engine
		// runs in). The engine cannot be torn down beneath it; exit as soon as it returns.
		page_unload_pending = true;
		return;
	}
	exit_runtime();
}
#endif

static void main_loop_iteration() {
#ifndef PROXY_TO_PTHREAD_ENABLED
	uint64_t current_ticks = os->get_ticks_usec();
#endif

	bool force_draw = false;
	if (DisplayServerWeb *web_display_server = get_web_display_server()) {
		force_draw = web_display_server->check_size_force_redraw();
	}
	if (force_draw) {
		Main::force_redraw();
#ifndef PROXY_TO_PTHREAD_ENABLED
	} else if (current_ticks < target_ticks) {
		return; // Skip frame.
#endif
	}

	if (os->main_loop_iterate()) {
		emscripten_cancel_main_loop(); // Cancel current loop and set the cleanup one.
		emscripten_set_main_loop(exit_callback, -1, false);
		godot_js_os_finish_async(cleanup_after_sync);
	}

#ifndef PROXY_TO_PTHREAD_ENABLED
	DisplayServer *display_server = DisplayServer::get_singleton();
	const uint64_t frame_delay = os->get_frame_delay(display_server ? display_server->window_can_draw() : false);
	if (frame_delay > 0) {
		current_ticks = os->get_ticks_usec();
		if (current_ticks - target_ticks > 1000000) {
			// When the host pauses callbacks, avoid accumulating stale delay.
			target_ticks = current_ticks;
		}
		target_ticks += frame_delay;
		target_ticks = MIN(MAX(target_ticks, current_ticks - frame_delay), current_ticks + frame_delay);
	}
#endif
}

void main_loop_callback() {
#if defined(THREADS_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED)
	main_loop_callback_running = true;
	main_loop_iteration();
	main_loop_callback_running = false;
	if (page_unload_pending) {
		exit_runtime();
	}
#else
	main_loop_iteration();
#endif
}

void print_web_header() {
	// Emscripten.
	char *emscripten_version_char = godot_js_emscripten_get_version();
	String emscripten_version = vformat("Emscripten %s", emscripten_version_char);
	// `free()` is used here because it's not memory that was allocated by Godot.
	free(emscripten_version_char);

	// Build features.
	String thread_support = OS::get_singleton()->has_feature("threads")
			? "multi-threaded"
			: "single-threaded";
	String extensions_support = OS::get_singleton()->has_feature("web_extensions")
			? "GDExtension support"
			: "no GDExtension support";

	Vector<String> build_configuration = { emscripten_version, thread_support, extensions_support };
	print_line(vformat("Build configuration: %s.", String(", ").join(build_configuration)));
}

/// When calling main, it is assumed FS is setup and synced.
extern EMSCRIPTEN_KEEPALIVE int godot_web_main(int argc, char *argv[]) {
	godot_init_profiler();

	os = new OS_Web();

#ifdef TOOLS_ENABLED
	EditorNode::add_init_callback(&EditorDebuggerServerMessagePort::initialize);
#endif

	// We must override main when testing is enabled
	TEST_MAIN_OVERRIDE

	Error err = Main::setup(argv[0], argc - 1, &argv[1]);

	// Proper shutdown in case of setup failure.
	if (err != OK) {
		// Will only exit after sync.
		emscripten_set_main_loop(exit_callback, -1, false);
		godot_js_os_finish_async(cleanup_after_sync);
		if (err == ERR_HELP) { // Returned by --help and --version, so success.
			return EXIT_SUCCESS;
		}
		return EXIT_FAILURE;
	}

	print_web_header();

	main_started = true;
#if defined(THREADS_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED)
	godot_js_os_page_unload_cb(&page_unload_callback);
#endif

	// Ease up compatibility.
	ResourceLoader::set_abort_on_missing_resources(false);

	int ret = Main::start();
	os->set_exit_code(ret);
	os->get_main_loop()->initialize();
#ifdef TOOLS_ENABLED
	if (Engine::get_singleton()->is_project_manager_hint() && FileAccess::exists("/tmp/preload.zip")) {
		PackedStringArray ps;
		ps.push_back("/tmp/preload.zip");
		SceneTree::get_singleton()->get_root()->emit_signal(SNAME("files_dropped"), ps);
	}
#endif
	emscripten_set_main_loop(main_loop_callback, -1, false);
	// Immediately run the first iteration.
	// We are inside an animation frame, we want to immediately draw on the newly setup canvas.
	main_loop_callback();

	return os->get_exit_code();
}
