/**************************************************************************/
/*  main_pack_path.h                                                      */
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

#pragma once

#include "core/error/error_list.h"
#include "core/string/ustring.h"

namespace WebMainPackPath {

// Resolve only physical main-pack locators. Keep the same virtual lookup and
// backend selection as FileAccess::open, and preserve symlink-sensitive "..".
template <typename GetCurrentDirectory>
Error resolve(const String &p_path, bool p_enabled_packed_match, GetCurrentDirectory p_get_current_directory, String &r_path) {
	r_path = p_path;
	if (p_path.is_empty() || p_enabled_packed_match ||
			p_path.begins_with("res://") || p_path.begins_with("uid://") ||
			p_path.begins_with("user://") || p_path.begins_with("pipe://")) {
		return OK;
	}

	const String filesystem_path = p_path.replace_char('\\', '/');
	// Web uses Unix filesystem rules. A URL-like filename is not absolute just
	// because String::is_absolute_path recognizes its "://".
	if (filesystem_path.begins_with("/")) {
		r_path = filesystem_path;
		return OK;
	}

	const String current_directory = p_get_current_directory();
	// OS_Unix::get_cwd returns "." if getcwd fails. Never retain a relative
	// container locator after failing to obtain its absolute startup base.
	if (!current_directory.begins_with("/")) {
		return ERR_CANT_OPEN;
	}

	r_path = current_directory.path_join(filesystem_path);
	return OK;
}

} // namespace WebMainPackPath
