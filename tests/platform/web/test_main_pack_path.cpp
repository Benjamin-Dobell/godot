/**************************************************************************/
/*  test_main_pack_path.cpp                                               */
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

#include "tests/test_macros.h"

TEST_FORCE_LINK(test_main_pack_path)

#include "platform/web/main_pack_path.h"

namespace TestWebMainPackPath {

TEST_CASE("[WebMainPackPath] Relative physical containers use the final startup directory") {
	const struct {
		const char *input;
		const char *directory;
		const char *expected;
	} cases[] = {
		{ "index.pck", "/", "/index.pck" },
		{ "custom/game.pck", "/", "/custom/game.pck" },
		{ "game.pck", "/project", "/project/game.pck" },
		{ "game.pck", "/project/", "/project/game.pck" },
		{ "custom pack/game.pck", "/project with spaces", "/project with spaces/custom pack/game.pck" },
		{ "custom\\game.pck", "/project", "/project/custom/game.pck" },
	};

	for (const auto &test : cases) {
		INFO("input: ", test.input, "; directory: ", test.directory);
		int directory_calls = 0;
		String resolved = "previous result";
		CHECK(WebMainPackPath::resolve(test.input, false, [&]() -> String {
			++directory_calls;
			return test.directory; }, resolved) == OK);
		CHECK(resolved == test.expected);
		CHECK(directory_calls == 1);
	}
}

TEST_CASE("[WebMainPackPath] Rooted physical containers do not query the directory") {
	const struct {
		const char *input;
		const char *expected;
	} cases[] = {
		{ "/packs/game.pck", "/packs/game.pck" },
		{ "//index.pck", "//index.pck" },
		{ "\\packs\\game.pck", "/packs/game.pck" },
		{ "/packs\\game.pck", "/packs/game.pck" },
	};

	for (const auto &test : cases) {
		INFO("input: ", test.input);
		int directory_calls = 0;
		String resolved;
		CHECK(WebMainPackPath::resolve(test.input, false, [&]() -> String {
			++directory_calls;
			return "."; }, resolved) == OK);
		CHECK(resolved == test.expected);
		CHECK(directory_calls == 0);
	}
}

TEST_CASE("[WebMainPackPath] Physical URI-like names remain filesystem text") {
	const struct {
		const char *input;
		const char *expected;
	} cases[] = {
		{ "https://host/game.pck?version=1#pack", "/project/https://host/game.pck?version=1#pack" },
		{ "C:/packs/game.pck", "/project/C:/packs/game.pck" },
		{ "res:/game.pck", "/project/res:/game.pck" },
		{ "RES://game.pck", "/project/RES://game.pck" },
		{ "folder/res://game.pck", "/project/folder/res://game.pck" },
	};

	for (const auto &test : cases) {
		INFO("input: ", test.input);
		int directory_calls = 0;
		String resolved;
		CHECK(WebMainPackPath::resolve(test.input, false, [&]() -> String {
			++directory_calls;
			return "/project"; }, resolved) == OK);
		CHECK(resolved == test.expected);
		CHECK(directory_calls == 1);
	}
}

TEST_CASE("[WebMainPackPath] Container traversal keeps symlink-sensitive components") {
	const struct {
		const char *input;
		const char *expected;
	} cases[] = {
		{ "linked/../game.pck", "/project/linked/../game.pck" },
		{ "./packs//game.pck", "/project/./packs//game.pck" },
		{ "../game.pck", "/project/../game.pck" },
		{ "/linked/../game.pck", "/linked/../game.pck" },
	};

	for (const auto &test : cases) {
		INFO("input: ", test.input);
		String resolved;
		CHECK(WebMainPackPath::resolve(test.input, false, []() -> String { return "/project"; }, resolved) == OK);
		CHECK(resolved == test.expected);
	}
}

TEST_CASE("[WebMainPackPath] Backend aliases retain their spelling without querying the directory") {
	const char *paths[] = {
		"res://nested/../game.pck",
		"uid://packed_container",
		"user://downloaded\\game.pck",
		"pipe://container",
	};

	for (const char *path : paths) {
		INFO("input: ", path);
		int directory_calls = 0;
		String resolved = "previous result";
		CHECK(WebMainPackPath::resolve(path, false, [&]() -> String {
			++directory_calls;
			return "."; }, resolved) == OK);
		CHECK(resolved == path);
		CHECK(directory_calls == 0);
	}
}

TEST_CASE("[WebMainPackPath] Enabled packed lookup retains virtual container locators") {
	const String original = "nested\\game.pck";
	int directory_calls = 0;
	String resolved;
	auto get_directory = [&]() -> String {
		++directory_calls;
		return "/project";
	};

	CHECK(WebMainPackPath::resolve(original, true, get_directory, resolved) == OK);
	CHECK(resolved == original);
	CHECK(directory_calls == 0);

	// An unavailable packed lookup must resolve the physical filesystem instead.
	CHECK(WebMainPackPath::resolve(original, false, get_directory, resolved) == OK);
	CHECK(resolved == "/project/nested/game.pck");
	CHECK(directory_calls == 1);
}

TEST_CASE("[WebMainPackPath] Missing main-pack arguments do not query the directory") {
	int directory_calls = 0;
	String resolved = "previous result";
	CHECK(WebMainPackPath::resolve("", false, [&]() -> String {
		++directory_calls;
		return "."; }, resolved) == OK);
	CHECK(resolved.is_empty());
	CHECK(directory_calls == 0);
}

TEST_CASE("[WebMainPackPath] Invalid startup directories fail without a partial locator") {
	const char *directories[] = { "", ".", "relative/project", "C:/project", "\\project" };
	const String original = "custom\\game.pck";

	for (const char *directory : directories) {
		INFO("directory: ", directory);
		int directory_calls = 0;
		String resolved = "previous result";
		CHECK(WebMainPackPath::resolve(original, false, [&]() -> String {
			++directory_calls;
			return directory; }, resolved) == ERR_CANT_OPEN);
		CHECK(resolved == original);
		CHECK(directory_calls == 1);
	}
}

TEST_CASE("[WebMainPackPath] Relative resolution uses one directory snapshot") {
	int directory_calls = 0;
	String resolved;
	CHECK(WebMainPackPath::resolve("index.pck", false, [&]() -> String {
		++directory_calls;
		return directory_calls == 1 ? "/project" : "/userfs/temporary"; }, resolved) == OK);
	CHECK(resolved == "/project/index.pck");
	CHECK(directory_calls == 1);
}

} // namespace TestWebMainPackPath
