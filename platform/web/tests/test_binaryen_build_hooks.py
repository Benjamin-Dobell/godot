#!/usr/bin/env python3
"""Mocked build-hook checks; no compiler, Wasm, or capability executable runs.

Run only after review, with ``python3 -B``. Fixtures are small, uniquely named,
retained under integration/unit-fixtures, and never cleaned up. Override the
platform checkout with BREAKA_PLATFORM_ROOT when testing a different checkout.
"""

import ast
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import unittest
import uuid
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest import mock

WEB = Path(__file__).resolve().parents[1]
GODOT = WEB.parents[1]
PLATFORM = Path(os.environ.get("BREAKA_PLATFORM_ROOT", str(GODOT.parent / "breaka" / "breaka-platform")))
FIXTURES = PLATFORM / ".tmp/binaryen-lazy-table-20261019/integration/unit-fixtures"
HELPER_PATH = WEB / "emscripten_helpers.py"
EXTENSIONS = ("godot-apriltag", "godot-sqlite", "godot-scene-synchronizer")


def load_helpers():
    # Avoid depending on an installed SCons or invoking its compiler discovery.
    scons = ModuleType("SCons")
    util = ModuleType("SCons.Util")
    util.WhereIs = mock.Mock(name="unconfigured_compiler_lookup")
    scons.Util = util
    spec = importlib.util.spec_from_file_location("binaryen_hook_test_helpers", HELPER_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError("Cannot load the build helper under test")
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, {"SCons": scons, "SCons.Util": util}):
        spec.loader.exec_module(module)
    return module


HELPERS = load_helpers()
LIBRARIES = {
    "libdylink.js": (
        "$getDylinkMetadata: (binary) => {},\n"
        "$loadWebAssemblyModule: (binary, flags, libName, localScope, handle) => {},\n"
        "$updateGOT: (exports, replace) => {},\n"
    ),
    "libaddfunction.js": (
        "$updateTableMap: (offset, count) => {},\n"
        "$getFunctionAddress: (func) => {},\n"
        "$getEmptyTableSlot: () => {},\n"
        "$removeFunction: (index) => {},\n"
    ),
    "libcore.js": "$getWasmTableEntry: (funcPtr) => {},\n",
    "libpthread.js": "$registerTLSInit: (tlsInitFunc, moduleExports, metadata) => {},\n",
}
DRIVER = {
    "tools/link.py": "BREAKA_LAZY_TABLE_TOOLCHAIN_ABI = 1\n",
    "src/settings.js": 'var LAZY_FUNCTION_TABLE = "";\n',
}
TOOL_BYTES = b"fixture data only; subprocess.run is mocked\n"
LIBRARY_BYTES = b"linked Binaryen library fixture; never loaded\n"
TOOL_RELATIVE = "bin/" + ("wasm-opt.exe" if os.name == "nt" else "wasm-opt")
BINARYEN_FILES = {TOOL_RELATIVE: TOOL_BYTES, "lib/libbinaryen.dylib": LIBRARY_BYTES}


class BuildEnvironment(dict[str, object]):
    def __init__(self, command_environment=None, platform="web"):
        super().__init__(
            platform=platform, ENV={} if command_environment is None else command_environment, LINKFLAGS=[]
        )

    def Append(self, **values):
        for key, value in values.items():
            self.setdefault(key, []).extend(value)


class SDKFixture:
    def __init__(self, overrides=None, omitted=(), manifest=None, manifest_bytes=None, symlink_escape=False):
        self.root = FIXTURES / uuid.uuid4().hex
        self.root.mkdir(parents=True, exist_ok=False)
        self.sdk = self.root / "sdk"
        self.binaryen = self.root / "binaryen"
        self.tool = self.binaryen / TOOL_RELATIVE
        self.manifest = self.binaryen / "breaka-toolchain.json"
        self.manifest_data = (
            {
                "version": 1,
                "files": {name: hashlib.sha256(contents).hexdigest() for name, contents in BINARYEN_FILES.items()},
            }
            if manifest is None
            else manifest
        )
        if symlink_escape:
            self.manifest_data["files"]["lib/escape.dylib"] = hashlib.sha256(LIBRARY_BYTES).hexdigest()
        self.manifest_bytes = (
            (json.dumps(self.manifest_data, sort_keys=True) + "\n").encode()
            if manifest_bytes is None
            else manifest_bytes
        )
        self.manifest_sha = hashlib.sha256(self.manifest_bytes).hexdigest()
        payloads = {"sdk/src/lib/" + name: text.encode() for name, text in LIBRARIES.items()}
        payloads.update({"sdk/" + name: text.encode() for name, text in DRIVER.items()})
        payloads.update({
            "sdk/emscripten-version.txt": b'"6.0.12"\n',
            "sdk/emcc": b"compiler placeholder; never executed\n",
            "binaryen/breaka-toolchain.json": self.manifest_bytes,
        })
        payloads.update({"binaryen/" + name: contents for name, contents in BINARYEN_FILES.items()})
        payloads.update(overrides or {})
        for relative, contents in payloads.items():
            if relative in omitted:
                continue
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as handle:
                handle.write(contents)
        if symlink_escape:
            target = self.root / "outside-binaryen.dylib"
            with target.open("xb") as handle:
                handle.write(LIBRARY_BYTES)
            (self.binaryen / "lib/escape.dylib").symlink_to(target)
        metadata = {"purpose": "mocked build-hook fixture", "retained": True, "executablesRun": False}
        with (self.root / "fixture.json").open("x", encoding="utf-8") as handle:
            json.dump(metadata, handle, indent=2)
            handle.write("\n")

    def pins(self, libraries=None, driver=None):
        # Only synthetic fixtures use synthetic pins. Production pins stay intact.
        library_text = LIBRARIES if libraries is None else libraries
        driver_text = DRIVER if driver is None else driver
        return mock.patch.multiple(
            HELPERS,
            LAZY_TABLE_EMSCRIPTEN_FILES={
                name: hashlib.sha256(text.encode()).hexdigest() for name, text in library_text.items()
            },
            LAZY_TABLE_DRIVER_FILES={
                name: hashlib.sha256(text.encode()).hexdigest() for name, text in driver_text.items()
            },
        )

    def inputs(self):
        return [str(self.sdk / "src/lib" / name) for name in LIBRARIES] + [
            str(self.sdk / "emscripten-version.txt"),
            *[str(self.sdk / name) for name in DRIVER],
        ]

    def binaryen_inputs(self):
        return [str(self.manifest)] + [str(self.binaryen / name) for name in sorted(self.manifest_data["files"])]


def capability(command, **kwargs):
    argument = command[-1]
    if argument == "--version":
        return SimpleNamespace(stdout="wasm-opt version 133\n", stderr="")
    if argument == "--help":
        return SimpleNamespace(stdout="  --breaka-lazy-table  guarded function tables\n", stderr="")
    raise AssertionError("Unexpected subprocess query: " + repr(command))


class BinaryenToolchainTests(unittest.TestCase):
    def configure(self, fixture, env=None, role="side", probe=capability, manifest_sha=None):
        actual_env = BuildEnvironment({"PATH": "fixture-build-path"}) if env is None else env
        with (
            fixture.pins(),
            mock.patch.object(HELPERS, "WhereIs", return_value=str(fixture.sdk / "emcc")) as lookup,
            mock.patch.object(HELPERS.os, "access", return_value=True),
            mock.patch.object(HELPERS.subprocess, "run", side_effect=probe) as run,
        ):
            digest = fixture.manifest_sha if manifest_sha is None else manifest_sha
            inputs = HELPERS.configure_binaryen_toolchain(actual_env, str(fixture.binaryen), digest, role)
        return actual_env, inputs, lookup, run

    def test_ordinary_eager_needs_no_sdk_and_changes_nothing(self):
        env = BuildEnvironment({"PATH": "ordinary-path"})
        original_environment = env["ENV"]
        with (
            mock.patch.object(HELPERS, "WhereIs", side_effect=AssertionError("SDK lookup in eager default")),
            mock.patch.object(HELPERS.subprocess, "run", side_effect=AssertionError("Tool query in eager default")),
        ):
            self.assertEqual(HELPERS.configure_binaryen_toolchain(env, "", ""), [])
        self.assertIs(env["ENV"], original_environment)
        self.assertEqual(env, {"platform": "web", "ENV": {"PATH": "ordinary-path"}, "LINKFLAGS": []})

    def test_each_role_and_exact_source_tool_dependencies(self):
        fixture = SDKFixture()
        for role in (None, "main", "side", "guarded-side"):
            with self.subTest(role=role):
                env, inputs, lookup, run = self.configure(fixture, role=role)
                self.assertEqual(inputs, fixture.inputs() + fixture.binaryen_inputs() + [str(HELPER_PATH)])
                self.assertEqual(env["LINKFLAGS"], [] if role is None else ["-sLAZY_FUNCTION_TABLE=" + role])
                self.assertEqual(env["ENV"]["EM_BINARYEN_ROOT"], str(fixture.binaryen))
                lookup.assert_called_once_with("emcc", path="fixture-build-path")
                self.assertEqual(
                    [call.args[0] for call in run.call_args_list],
                    [
                        [str(fixture.tool), "--version"],
                        [str(fixture.tool), "--help"],
                    ],
                )
                for call in run.call_args_list:
                    self.assertEqual(call.kwargs, {"capture_output": True, "text": True, "check": True, "timeout": 15})

    def test_environment_is_copied_without_mutating_sibling_or_process(self):
        fixture = SDKFixture()
        shared = {"PATH": "fixture-build-path", "RETAINED_SETTING": "yes"}
        sibling = BuildEnvironment(shared)
        env = BuildEnvironment(shared)
        process_before = dict(os.environ)
        env, _, _, _ = self.configure(fixture, env=env)
        self.assertIsNot(env["ENV"], shared)
        self.assertIs(sibling["ENV"], shared)
        self.assertEqual(shared, {"PATH": "fixture-build-path", "RETAINED_SETTING": "yes"})
        self.assertEqual(dict(os.environ), process_before)

    def test_process_environment_object_is_not_mutated(self):
        fixture = SDKFixture()
        process_before = dict(os.environ)
        env, _, _, _ = self.configure(fixture, env=BuildEnvironment(os.environ))
        self.assertIsNot(env["ENV"], os.environ)
        self.assertEqual(dict(os.environ), process_before)

    def test_invalid_role_and_incomplete_selection_fail_before_probes(self):
        cases = [
            ("", "", "bogus"),
            ("", "", "side"),
            ("", "0" * 64, None),
            ("root", "", None),
            ("root", "A" * 64, None),
        ]
        with mock.patch.object(HELPERS.subprocess, "run", side_effect=AssertionError("Unexpected probe")):
            for root, digest, role in cases:
                with self.subTest(root=root, role=role), self.assertRaises(RuntimeError):
                    HELPERS.configure_binaryen_toolchain(BuildEnvironment(), root, digest, role)

    def test_custom_sdk_is_rejected_for_non_web(self):
        with self.assertRaisesRegex(RuntimeError, "only for platform=web"):
            HELPERS.configure_binaryen_toolchain(BuildEnvironment(platform="macos"), "root", "0" * 64)

    def test_wrong_manifest_digest_or_missing_manifest_fails_before_probe(self):
        for fixture, digest in (
            (SDKFixture(), "0" * 64),
            (SDKFixture(omitted=("binaryen/breaka-toolchain.json",)), None),
        ):
            with self.subTest(fixture=fixture.root), self.assertRaises(RuntimeError):
                self.configure(fixture, manifest_sha=digest, probe=AssertionError("Unexpected capability probe"))

    def test_manifest_digest_binds_exact_bytes_not_only_json_values(self):
        original = SDKFixture()
        reformatted = SDKFixture(manifest_bytes=original.manifest_bytes + b"\n")
        self.assertEqual(json.loads(original.manifest_bytes), json.loads(reformatted.manifest_bytes))
        with self.assertRaises(RuntimeError):
            self.configure(
                reformatted, manifest_sha=original.manifest_sha, probe=AssertionError("Unexpected capability probe")
            )

    def test_changed_library_is_rejected_with_unchanged_wasm_opt(self):
        fixture = SDKFixture({"binaryen/lib/libbinaryen.dylib": b"changed linked library\n"})
        self.assertEqual(fixture.tool.read_bytes(), TOOL_BYTES)
        with self.assertRaises(RuntimeError):
            self.configure(fixture, probe=AssertionError("Unattested library reached capability query"))

    def test_fresh_manifest_accepts_changed_library_and_tracks_every_payload(self):
        changed = b"new qualified linked library\n"
        manifest = {
            "version": 1,
            "files": {
                TOOL_RELATIVE: hashlib.sha256(TOOL_BYTES).hexdigest(),
                "lib/libbinaryen.dylib": hashlib.sha256(changed).hexdigest(),
            },
        }
        fixture = SDKFixture({"binaryen/lib/libbinaryen.dylib": changed}, manifest=manifest)
        self.assertEqual(fixture.tool.read_bytes(), TOOL_BYTES)
        _, inputs, _, _ = self.configure(fixture)
        self.assertEqual(inputs, fixture.inputs() + fixture.binaryen_inputs() + [str(HELPER_PATH)])
        self.assertIn(str(fixture.binaryen / "lib/libbinaryen.dylib"), inputs)

    def test_manifest_payloads_must_exist_and_match_hashes(self):
        for relative in BINARYEN_FILES:
            for fixture in (
                SDKFixture(omitted=("binaryen/" + relative,)),
                SDKFixture({"binaryen/" + relative: b"payload differs\n"}),
            ):
                with self.subTest(relative=relative, fixture=fixture.root), self.assertRaises(RuntimeError):
                    self.configure(fixture, probe=AssertionError("Invalid payload reached capability query"))

    def test_duplicate_json_keys_and_malformed_json_are_rejected(self):
        digest = hashlib.sha256(TOOL_BYTES).hexdigest()
        documents = (
            b'{"version":1,"version":1,"files":{}}',
            (f'{{"version":1,"files":{{"{TOOL_RELATIVE}":"{digest}","{TOOL_RELATIVE}":"{digest}"}}}}').encode(),
            b'{"version":1,"files":',
            b"\xff",
            b"null",
            b"false",
        )
        for document in documents:
            fixture = SDKFixture(manifest_bytes=document)
            with self.subTest(document=document), self.assertRaises(RuntimeError):
                self.configure(fixture, probe=AssertionError("Invalid JSON reached capability query"))

    def test_manifest_schema_is_exact_and_version_is_not_boolean(self):
        files = {TOOL_RELATIVE: hashlib.sha256(TOOL_BYTES).hexdigest()}
        documents = (
            [],
            {"version": 1},
            {"files": files},
            {"version": True, "files": files},
            {"version": 1.0, "files": files},
            {"version": "1", "files": files},
            {"version": 2, "files": files},
            {"version": 1, "files": files, "extra": 1},
            {"version": 1, "files": []},
            {"version": 1, "files": {}},
            {"version": 1, "files": {"lib/libbinaryen.dylib": hashlib.sha256(LIBRARY_BYTES).hexdigest()}},
        )
        for document in documents:
            fixture = SDKFixture(manifest=document)
            with self.subTest(document=document), self.assertRaises(RuntimeError):
                self.configure(fixture, probe=AssertionError("Invalid schema reached capability query"))

    def test_manifest_hashes_are_lowercase_sha256_strings(self):
        for digest in ("0" * 63, "0" * 65, "A" * 64, "g" * 64, True, None):
            fixture = SDKFixture(manifest={"version": 1, "files": {TOOL_RELATIVE: digest}})
            with self.subTest(digest=digest), self.assertRaises(RuntimeError):
                self.configure(fixture, probe=AssertionError("Invalid hash reached capability query"))

    def test_noncanonical_absolute_parent_and_backslash_paths_are_rejected(self):
        for relative in (
            "",
            ".",
            "./lib/file",
            "lib//file",
            "lib/../file",
            "../file",
            "/absolute/file",
            "lib\\file",
            "lib/file/",
        ):
            files = {
                TOOL_RELATIVE: hashlib.sha256(TOOL_BYTES).hexdigest(),
                relative: hashlib.sha256(LIBRARY_BYTES).hexdigest(),
            }
            fixture = SDKFixture(manifest={"version": 1, "files": files})
            with self.subTest(relative=relative), self.assertRaises(RuntimeError):
                self.configure(fixture, probe=AssertionError("Unsafe path reached capability query"))

    def test_symlink_escape_is_rejected_before_payload_or_capability_use(self):
        fixture = SDKFixture(symlink_escape=True)
        with self.assertRaises(RuntimeError):
            self.configure(fixture, probe=AssertionError("Escaping symlink reached capability query"))

    def test_non_executable_tool_and_missing_compiler_are_rejected(self):
        fixture = SDKFixture()
        with (
            fixture.pins(),
            mock.patch.object(HELPERS.os, "access", return_value=False),
            mock.patch.object(HELPERS.subprocess, "run", side_effect=AssertionError("Unexpected capability probe")),
        ):
            with self.assertRaisesRegex(RuntimeError, "not executable"):
                HELPERS.configure_binaryen_toolchain(
                    BuildEnvironment(), str(fixture.binaryen), fixture.manifest_sha, "side"
                )
        with (
            fixture.pins(),
            mock.patch.object(HELPERS.os, "access", return_value=True),
            mock.patch.object(HELPERS, "WhereIs", return_value=None),
            mock.patch.object(HELPERS.subprocess, "run", side_effect=AssertionError("Unexpected capability probe")),
        ):
            with self.assertRaisesRegex(RuntimeError, "Cannot find.*compiler"):
                HELPERS.configure_binaryen_toolchain(
                    BuildEnvironment(), str(fixture.binaryen), fixture.manifest_sha, "side"
                )

    def test_binaryen_version_and_exact_registered_pass_are_required(self):
        outputs = [
            {"--version": "wasm-opt version 123", "--help": "  --breaka-lazy-table"},
            {"--version": "wasm-opt version 133", "--help": "  --breaka-lazy-table-other"},
            {"--version": "wasm-opt version 133", "--help": "unsupported --breaka-lazy-table"},
        ]
        fixture = SDKFixture()
        for output in outputs:

            def probe(command, **kwargs):
                return SimpleNamespace(stdout=output[command[-1]], stderr="")

            with self.subTest(output=output), self.assertRaises(RuntimeError):
                self.configure(fixture, probe=probe)

    def test_failed_or_timed_out_capability_queries_are_reported(self):
        fixture = SDKFixture()
        for error in (
            OSError("not launchable"),
            subprocess.CalledProcessError(1, ["fixture"]),
            subprocess.TimeoutExpired(["fixture"], 15),
        ):
            with (
                self.subTest(error=type(error).__name__),
                self.assertRaisesRegex(RuntimeError, "Cannot query selected Binaryen capability"),
            ):
                self.configure(fixture, probe=error)

    def test_exact_sdk_source_hashes_and_version_are_required(self):
        mutations = [
            ({"sdk/src/lib/libcore.js": b"changed library\n"}, "audited Emscripten"),
            ({"sdk/tools/link.py": b"changed driver\n"}, "driver source differs"),
            ({"sdk/src/settings.js": b"changed setting\n"}, "driver source differs"),
            ({"sdk/emscripten-version.txt": b'"6.0.13"\n'}, "requires Emscripten 6.0.12"),
            ({"sdk/emscripten-version.txt": b"6.0.12\n"}, "Cannot read pinned Emscripten version"),
            ({"sdk/emscripten-version.txt": b'"4.0.19"\n'}, "requires Emscripten 6.0.12"),
        ]
        for overrides, message in mutations:
            fixture = SDKFixture(overrides)
            with (
                self.subTest(path=next(iter(overrides))),
                fixture.pins(),
                self.assertRaisesRegex(RuntimeError, message),
            ):
                HELPERS.validate_lazy_table_toolchain(str(fixture.sdk / "emcc"))

    def test_missing_sdk_inputs_fail_closed(self):
        for missing in ("sdk/src/lib/libcore.js", "sdk/tools/link.py", "sdk/emscripten-version.txt"):
            fixture = SDKFixture(omitted=(missing,))
            with self.subTest(missing=missing), fixture.pins(), self.assertRaises(RuntimeError):
                HELPERS.validate_lazy_table_toolchain(str(fixture.sdk / "emcc"))

    def test_signatures_abi_and_setting_are_checked_after_hashes(self):
        libraries = dict(LIBRARIES, **{"libcore.js": "$getWasmTableEntry: (different) => {},\n"})
        driver_without_abi = dict(DRIVER, **{"tools/link.py": "BREAKA_LAZY_TABLE_TOOLCHAIN_ABI = 2\n"})
        driver_without_setting = dict(DRIVER, **{"src/settings.js": 'var LAZY_FUNCTION_TABLE_OTHER = "";\n'})
        for libs, driver, message in (
            (libraries, DRIVER, "signature changed"),
            (LIBRARIES, driver_without_abi, "ABI marker is missing"),
            (LIBRARIES, driver_without_setting, "setting is missing"),
        ):
            overrides = {"sdk/src/lib/" + name: value.encode() for name, value in libs.items()}
            overrides.update({"sdk/" + name: value.encode() for name, value in driver.items()})
            fixture = SDKFixture(overrides)
            with (
                self.subTest(message=message),
                fixture.pins(libs, driver),
                self.assertRaisesRegex(RuntimeError, message),
            ):
                HELPERS.validate_lazy_table_toolchain(str(fixture.sdk / "emcc"))

    def test_json_sdk_version_is_supported(self):
        fixture = SDKFixture({"sdk/emscripten-version.txt": b'"6.0.12"\n'})
        with fixture.pins():
            self.assertEqual(HELPERS.validate_lazy_table_toolchain(str(fixture.sdk / "emcc")), fixture.inputs())


class HookWiringTests(unittest.TestCase):
    def test_engine_has_default_eager_options_and_ensure_export(self):
        text = (WEB / "detect.py").read_text(encoding="utf-8")
        tree = ast.parse(text)
        lazy_option = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "BoolVariable"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value == "lazy_function_table"
        ]
        self.assertEqual(len(lazy_option), 1)
        self.assertIs(ast.literal_eval(lazy_option[0].args[2]), False)
        self.assertIn('("binaryen_root", "Explicit Binaryen SDK root (contains bin/wasm-opt)", "")', text)
        manifest_options = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Tuple)
            and node.elts
            and isinstance(node.elts[0], ast.Constant)
            and node.elts[0].value == "binaryen_manifest_sha256"
        ]
        self.assertEqual(len(manifest_options), 1)
        self.assertEqual(ast.literal_eval(manifest_options[0].elts[-1]), "")
        self.assertNotIn('"binaryen_wasm_opt_sha256"', text)
        self.assertIn('"___breaka_lazy_ensure"', text)
        self.assertIn('env["BINARYEN_TOOLCHAIN_INPUTS"] = configure_binaryen_toolchain(', text)

    def test_engine_role_flags_precede_links_and_both_links_depend_on_tools(self):
        text = (WEB / "SCsub").read_text(encoding="utf-8")
        self.assertLess(
            text.index('sys_env.Append(LINKFLAGS=["-sLAZY_FUNCTION_TABLE=main"])'),
            text.index("sys_env.add_program(build_targets"),
        )
        self.assertLess(
            text.index('env.Append(LINKFLAGS=["-sLAZY_FUNCTION_TABLE=side"])'),
            text.index('env.add_program("#bin/godot.side'),
        )
        for target in ("sys_env.Depends(sys[0],", "env.Depends(wasm[0],"):
            self.assertIn(target + " lazy_table_mode)", text)
            self.assertIn(target + ' env["BINARYEN_TOOLCHAIN_INPUTS"])', text)
        self.assertNotIn("transform_lazy_table_binary", text)
        self.assertNotIn("lazy_table.py", text)
        # Unrelated JS source-map post-actions remain valid; Wasm post-actions do not.
        tree = ast.parse(text)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "AddPostAction"
            ):
                self.assertNotIn(ast.unparse(node.args[0]), ("sys[0]", "wasm[0]"))

    def test_non_dlink_link_tracks_selected_toolchain_inputs(self):
        tree = ast.parse((WEB / "SCsub").read_text(encoding="utf-8"))
        condition = ast.dump(ast.parse('env["dlink_enabled"]', mode="eval").body)
        branch = next(node for node in tree.body if isinstance(node, ast.If) and ast.dump(node.test) == condition)
        calls = [node for statement in branch.orelse for node in ast.walk(statement) if isinstance(node, ast.Call)]
        expected = ast.parse('sys_env.Depends(build[0], env["BINARYEN_TOOLCHAIN_INPUTS"])').body[0].value
        dependency = next((node for node in calls if ast.dump(node) == ast.dump(expected)), None)
        self.assertIsNotNone(dependency, "Non-dlink link must depend on the selected SDK and Binaryen contents")
        program = next(
            node for node in calls if isinstance(node.func, ast.Attribute) and node.func.attr == "add_program"
        )
        if dependency is not None:
            self.assertLess(program.lineno, dependency.lineno)

    def extension_prefix(self, name, arguments, platform):
        path = PLATFORM / name / "SConstruct"
        tree = ast.parse(path.read_text(encoding="utf-8"))
        start = next(
            index
            for index, node in enumerate(tree.body)
            if isinstance(node, ast.FunctionDef) and node.name == "table_option"
        )
        end = next(
            index
            for index in range(start, len(tree.body))
            if isinstance(tree.body[index], ast.If)
            and any(
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "configure_binaryen_toolchain"
                for node in ast.walk(tree.body[index])
            )
        )
        prefix = ast.Module(body=tree.body[start : end + 1], type_ignores=[])
        namespace = {
            "ARGUMENTS": dict(arguments),
            "SConscript": lambda path: BuildEnvironment(platform=platform),
            "os": os,
            "importlib": importlib,
        }
        # Execute only option/environment setup; no SharedLibrary/source collection.
        with mock.patch.object(
            importlib.util, "spec_from_file_location", side_effect=AssertionError("Unexpected custom helper load")
        ):
            exec(compile(prefix, str(path), "exec"), namespace)
        return namespace

    def test_all_extensions_build_eager_by_default_without_custom_sdk(self):
        for name in EXTENSIONS:
            for platform in ("web", "macos"):
                with self.subTest(extension=name, platform=platform):
                    namespace = self.extension_prefix(name, {}, platform)
                    self.assertEqual(namespace["function_table_mode"], "eager")
                    self.assertEqual(namespace["function_table_inputs"], [])
                    self.assertEqual(namespace["env"]["LINKFLAGS"], [])

    def test_extensions_reject_invalid_modes_and_legacy_postprocessor(self):
        for name in EXTENSIONS:
            for arguments in (
                {"lazy_function_table": "maybe"},
                {"lazy_function_table": "yes", "guarded_function_table": "yes"},
                {"lazy_table_transformer": "obsolete.py"},
                {"lazy_function_table": "yes"},
            ):
                with self.subTest(extension=name, arguments=arguments), self.assertRaises(ValueError):
                    self.extension_prefix(name, arguments, "web")
            with self.subTest(extension=name, platform="macos"), self.assertRaises(ValueError):
                self.extension_prefix(name, {"lazy_function_table": "yes"}, "macos")

    def test_extensions_share_helper_before_library_and_track_mode_and_inputs(self):
        for name in EXTENSIONS:
            text = (PLATFORM / name / "SConstruct").read_text(encoding="utf-8")
            with self.subTest(extension=name):
                self.assertLess(text.index("helpers.configure_binaryen_toolchain("), text.index("env.SharedLibrary("))
                self.assertIn('role=None if function_table_mode == "eager" else function_table_mode', text)
                self.assertIn('ARGUMENTS.pop("binaryen_manifest_sha256", "")', text)
                self.assertNotIn("binaryen_wasm_opt_sha256", text)
                self.assertIn('env.Depends(library, env.Value("function_table_mode=" + function_table_mode))', text)
                self.assertIn("env.Depends(library, function_table_inputs)", text)
                self.assertNotIn("AddPostAction", text)
                self.assertNotIn("subprocess", text)
                self.assertNotIn("lazy_table.py", text)


if __name__ == "__main__":
    unittest.main()
