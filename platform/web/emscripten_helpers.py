import hashlib
import json
import os
import re
import subprocess
from pathlib import Path, PurePosixPath

from SCons.Util import WhereIs

# These are the complete upstream files used by library_godot_lazy_table.js.
# Pinning just the semantic version misses local edits to the internal APIs.
LAZY_TABLE_EMSCRIPTEN_FILES = {
    "libdylink.js": "13c0b7f50028f6dd96d6a73fa236a613401cf0f670cdf65b501a8c790e6fbfd2",
    "libaddfunction.js": "56e587c41a15a2705994e9bfd867bcb48a2d9fda50d177ad206f70525975ebc1",
    "libcore.js": "31275fdc42ba8a322ed91ada33d3c17cd449c2e9011dd9c9091ef5039d6fce86",
    "libpthread.js": "de9c71c105acf52d2f2f31a9659ae8071454815d47b6110403fb345732eb475a",
}


# Source pins for the final, post-optimization driver hook. This is the SDK
# capability ABI; the compiled pass separately versions its metadata schema.
LAZY_TABLE_TOOLCHAIN_ABI = 1
LAZY_TABLE_BINARYEN_VERSION = 133
LAZY_TABLE_CAPABILITY_QUERY_TIMEOUT_SECONDS = 15
BINARYEN_MANIFEST_VERSION = 1
BINARYEN_HASH_READ_BYTES = 1024 * 1024
LAZY_TABLE_DRIVER_FILES = {
    "tools/link.py": "c66a886b1fba2ed583e1a355208a6e36af9989534d8ae1ae0f0536fc5834ae14",
    "src/settings.js": "ea8e972073c5dccb8807a79560cbee30810f50a09b97f6e722a74cf9adc871eb",
}


def validate_lazy_table_toolchain(emcc_path):
    """Verify the exact SDK source used by the runtime overrides and final pass."""
    compiler_dir = Path(emcc_path).resolve().parent
    # emsdk exposes emcc directly; Homebrew exposes a bin/emcc wrapper beside
    # libexec/emcc. Resolve both layouts without silently using another SDK.
    library_dir = compiler_dir / "src" / "lib"
    if not library_dir.is_dir():
        library_dir = compiler_dir.parent / "libexec" / "src" / "lib"
    signatures = {
        "libdylink.js": {
            "getDylinkMetadata": "binary",
            "loadWebAssemblyModule": "binary, flags, libName, localScope, handle",
            "updateGOT": "exports, replace",
        },
        "libaddfunction.js": {
            "updateTableMap": "offset, count",
            "getFunctionAddress": "func",
            "getEmptyTableSlot": "",
            "removeFunction": "index",
        },
        "libcore.js": {"getWasmTableEntry": "funcPtr"},
        "libpthread.js": {"registerTLSInit": "tlsInitFunc, moduleExports, metadata"},
    }
    checked_paths = []
    for name, expected_hash in LAZY_TABLE_EMSCRIPTEN_FILES.items():
        path = library_dir / name
        try:
            contents = path.read_bytes()
        except OSError as error:
            raise RuntimeError(f"lazy_function_table cannot read pinned Emscripten input {path}: {error}") from error
        if hashlib.sha256(contents).hexdigest() != expected_hash:
            raise RuntimeError(
                f"lazy_function_table requires the audited Emscripten 6.0.12 {name}; "
                f"{path} differs. Re-audit the library overrides before upgrading."
            )
        text = contents.decode("utf-8")
        for symbol, arguments in signatures[name].items():
            pattern = r"\$" + re.escape(symbol) + r":\s*\(" + re.escape(arguments) + r"\)\s*=>"
            if not re.search(pattern, text):
                raise RuntimeError(f"lazy_function_table internal signature changed: ${symbol}({arguments})")
        checked_paths.append(str(path))
    sdk_root = library_dir.parent.parent
    version_file = sdk_root / "emscripten-version.txt"
    try:
        version = json.loads(version_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise RuntimeError(f"Cannot read pinned Emscripten version {version_file}: {error}") from error
    if version != "6.0.12":
        raise RuntimeError("The function-table driver requires Emscripten 6.0.12")
    checked_paths.append(str(version_file))
    driver_text = {}
    for relative, expected_hash in LAZY_TABLE_DRIVER_FILES.items():
        path = sdk_root / relative
        try:
            contents = path.read_bytes()
        except OSError as error:
            raise RuntimeError(f"Cannot read pinned function-table driver {path}: {error}") from error
        if hashlib.sha256(contents).hexdigest() != expected_hash:
            raise RuntimeError(f"Function-table driver source differs from the audited ABI: {path}")
        driver_text[relative] = contents.decode("utf-8")
        checked_paths.append(str(path))
    abi_marker = rf"(?m)^BREAKA_LAZY_TABLE_TOOLCHAIN_ABI = {LAZY_TABLE_TOOLCHAIN_ABI}$"
    if not re.search(abi_marker, driver_text["tools/link.py"]):
        raise RuntimeError("Function-table driver ABI marker is missing")
    if 'var LAZY_FUNCTION_TABLE = "";' not in driver_text["src/settings.js"]:
        raise RuntimeError("Function-table driver setting is missing")
    return checked_paths


def _unique_manifest_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate Binaryen manifest key: {key}")
        result[key] = value
    return result


def _binaryen_package_path(root, relative):
    if not isinstance(relative, str) or "\\" in relative:
        raise RuntimeError("Binaryen manifest paths must be relative POSIX paths")
    normalized = PurePosixPath(relative)
    if normalized.is_absolute() or ".." in normalized.parts or str(normalized) != relative or relative == ".":
        raise RuntimeError(f"Binaryen manifest path is not canonical and root-relative: {relative}")
    path = root / relative
    try:
        resolved = path.resolve(strict=True)
        resolved.relative_to(root)
    except (OSError, ValueError, RuntimeError) as error:
        raise RuntimeError(f"Binaryen manifest path is missing or escapes binaryen_root: {relative}") from error
    if not resolved.is_file():
        raise RuntimeError(f"Binaryen manifest input is not a regular file: {relative}")
    return path


def _binaryen_file_digest(path):
    try:
        before = path.stat()
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(BINARYEN_HASH_READ_BYTES), b""):
                digest.update(block)
        after = path.stat()
    except OSError as error:
        raise RuntimeError(f"Cannot read selected Binaryen input {path}: {error}") from error
    if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
        raise RuntimeError(f"Selected Binaryen input changed during capability validation: {path}")
    return digest.hexdigest()


def configure_binaryen_toolchain(env, binaryen_root, manifest_sha256, role=None):
    """Select the pinned compiler package; keep ordinary builds unchanged.

    The SDK's registered pass runs in its normal final Binaryen phase. The
    package manifest binds both executable tools and their shared pass library.
    This function never opens or rewrites a Wasm link product.
    """
    if role is not None and role not in ("main", "side", "guarded-side"):
        raise RuntimeError("Function-table role must be main, side, or guarded-side")
    if not binaryen_root:
        if role is not None or manifest_sha256:
            raise RuntimeError("Function-table builds require an explicit binaryen_root")
        return []
    if env["platform"] != "web":
        raise RuntimeError("binaryen_root is supported only for platform=web")
    if not re.fullmatch(r"[a-f0-9]{64}", manifest_sha256):
        raise RuntimeError("An explicit binaryen_manifest_sha256 is required with binaryen_root")
    root = Path(binaryen_root).expanduser().resolve()
    manifest_path = _binaryen_package_path(root, "breaka-toolchain.json")
    try:
        manifest_bytes = manifest_path.read_bytes()
    except OSError as error:
        raise RuntimeError(f"Cannot read selected Binaryen manifest {manifest_path}: {error}") from error
    if hashlib.sha256(manifest_bytes).hexdigest() != manifest_sha256:
        raise RuntimeError("Selected Binaryen manifest does not match binaryen_manifest_sha256")
    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"), object_pairs_hook=_unique_manifest_object)
    except (UnicodeDecodeError, ValueError) as error:
        raise RuntimeError(f"Cannot parse selected Binaryen manifest: {error}") from error
    if not isinstance(manifest, dict) or set(manifest) != {"version", "files"}:
        raise RuntimeError("Binaryen manifest must contain only version and files")
    if type(manifest["version"]) is not int or manifest["version"] != BINARYEN_MANIFEST_VERSION:
        raise RuntimeError(f"Binaryen manifest version must be {BINARYEN_MANIFEST_VERSION}")
    files = manifest["files"]
    executable_relative = "bin/" + ("wasm-opt.exe" if os.name == "nt" else "wasm-opt")
    if not isinstance(files, dict) or not files or executable_relative not in files:
        raise RuntimeError(f"Binaryen manifest files must include {executable_relative}")
    package_inputs = []
    for relative, expected_hash in sorted(files.items()):
        if not isinstance(expected_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", expected_hash):
            raise RuntimeError(f"Invalid SHA-256 in Binaryen manifest: {relative}")
        path = _binaryen_package_path(root, relative)
        if _binaryen_file_digest(path) != expected_hash:
            raise RuntimeError(f"Selected Binaryen input does not match its manifest SHA-256: {relative}")
        package_inputs.append(str(path))
    executable = root / executable_relative
    if not os.access(executable, os.X_OK):
        raise RuntimeError(f"Selected Binaryen executable is not executable: {executable}")
    emcc = WhereIs("emcc", path=env["ENV"].get("PATH"))
    if emcc is None:
        raise RuntimeError("Cannot find the selected Emscripten compiler in the build PATH")
    inputs = validate_lazy_table_toolchain(emcc)
    for argument in ("--version", "--help"):
        try:
            result = subprocess.run(
                [str(executable), argument],
                capture_output=True,
                text=True,
                check=True,
                timeout=LAZY_TABLE_CAPABILITY_QUERY_TIMEOUT_SECONDS,
            )
        except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"Cannot query selected Binaryen capability ({argument}): {error}") from error
        output = result.stdout + result.stderr
        if argument == "--version":
            if not re.search(rf"\bwasm-opt version {LAZY_TABLE_BINARYEN_VERSION}\b", output):
                raise RuntimeError(f"Function-table builds require Binaryen {LAZY_TABLE_BINARYEN_VERSION}")
        elif not re.search(r"(?m)^\s*--breaka-lazy-table(?:\s|$)", output):
            raise RuntimeError("Selected Binaryen does not register --breaka-lazy-table")
    # godot-cpp intentionally inherits only selected variables. Pass this one
    # explicitly, and never mutate the caller's process environment or a clone.
    env["ENV"] = dict(env["ENV"])
    env["ENV"]["EM_BINARYEN_ROOT"] = str(root)
    if role is not None:
        env.Append(LINKFLAGS=["-sLAZY_FUNCTION_TABLE=" + role])
    return inputs + [str(manifest_path)] + package_inputs + [str(Path(__file__).resolve())]


def fix_sourcemap_offset(prefix_js_path, map_file_path):
    """Offsets the engine's source map so its mappings match its position in the final wrapped bundle."""
    try:
        with open(prefix_js_path, "r", encoding="utf-8") as f:
            line_offset = sum(1 for _ in f)

        if line_offset > 0:
            with open(map_file_path, "r", encoding="utf-8") as f:
                map_data = json.load(f)

            # Prepend one semicolon per prepended line to shift the map down.
            map_data["mappings"] = (";" * line_offset) + map_data.get("mappings", "")

            with open(map_file_path, "w", encoding="utf-8") as f:
                json.dump(map_data, f)
            print(f"[SourceMap Fix] Offset godot.js.map by {line_offset} lines.")
    except (OSError, json.JSONDecodeError) as e:
        print(f"[SourceMap Fix] Warning: Could not adjust source map offset: {e}")


def run_closure_compiler(target, source, env, for_signature):
    emcc = WhereIs("emcc", path=env["ENV"].get("PATH"))
    node = WhereIs("node", path=env["ENV"].get("PATH"))
    if emcc is None or node is None:
        raise RuntimeError("Closure requires emcc and node from the selected build PATH")
    sdk_root = Path(emcc).resolve().parent
    if not (sdk_root / "src" / "lib").is_dir():
        sdk_root = sdk_root.parent / "libexec"
    closure_bin = sdk_root / "node_modules" / ".bin" / "google-closure-compiler"
    if not closure_bin.is_file():
        raise RuntimeError(f"Selected Emscripten SDK is missing Closure: {closure_bin}")
    cmd = [node, str(closure_bin)]
    cmd.extend(["--compilation_level", "ADVANCED_OPTIMIZATIONS"])
    for allow in ["header", "callback"]:
        cmd.extend(["--extra_annotation_name", allow])
    if env["warnings"] != "none":
        if env["werror"]:
            cmd.append("--jscomp_error='*'")
        else:
            cmd.append("--jscomp_warning='*'")

    # Add Closure mapping flags
    cmd.extend([
        "--create_source_map=bin/godot.js.map",
        "--source_map_include_content",
        "--variable_renaming_report=bin/js_vars.map",
        "--property_renaming_report=bin/js_props.map",
        r"--output_wrapper=%output%//#sourceMappingURL=godot.js.map",
    ])

    for f in env["JSEXTERNS"]:
        cmd.extend(["--externs", f.get_abspath()])
    for f in source:
        cmd.extend(["--js", f.get_abspath()])
    cmd.extend(["--js_output_file", target[0].get_abspath()])
    return " ".join(cmd)


def create_engine_file(env, target, source, externs, threads_enabled):
    if env["use_closure_compiler"]:
        return env.BuildJS(target, source, JSEXTERNS=externs)
    subst_dict = {"___GODOT_THREADS_ENABLED": "true" if threads_enabled else "false"}
    return env.Substfile(target=target, source=[env.File(s) for s in source], SUBST_DICT=subst_dict)


def create_template_zip(env, js, wasm, side):
    from platform_methods import get_build_version

    binary_name = "godot.editor" if env.editor_build else "godot"
    zip_dir = env.Dir(env.GetTemplateZipPath())
    in_files = [
        js,
        wasm,
        "#platform/web/js/libs/audio.worklet.js",
        "#platform/web/js/libs/audio.position.worklet.js",
    ]
    out_files = [
        zip_dir.File(binary_name + ".js"),
        zip_dir.File(binary_name + ".wasm"),
        zip_dir.File(binary_name + ".audio.worklet.js"),
        zip_dir.File(binary_name + ".audio.position.worklet.js"),
    ]
    # Dynamic linking (extensions) specific.
    if env["dlink_enabled"]:
        in_files.append(side)  # Side wasm (contains the actual Godot code).
        out_files.append(zip_dir.File(binary_name + ".side.wasm"))

    service_worker = "#misc/dist/html/service-worker.js"
    if env.editor_build:
        # HTML
        html = "#misc/dist/html/editor.html"
        cache = [
            "godot.editor.html",
            "godot.editor.iframe.html",
            "offline.html",
            "godot.editor.js",
            "godot.editor.audio.worklet.js",
            "godot.editor.audio.position.worklet.js",
            "logo.svg",
            "favicon.png",
            "inter-regular.woff2",
            "inter-bold.woff2",
        ]
        opt_cache = ["godot.editor.wasm"]

        env["GODOT_WEB_FILESIZES"] = lambda: json.dumps({"godot.editor.wasm": wasm.get_size()})
        subst_dict = {
            "___GODOT_VERSION___": get_build_version(False),
            "___GODOT_NAME___": "GodotEngine",
            "___GODOT_CACHE___": json.dumps(cache),
            "___GODOT_OPT_CACHE___": json.dumps(opt_cache),
            "___GODOT_OFFLINE_PAGE___": "offline.html",
            "___GODOT_THREADS_ENABLED___": "true" if env["threads"] else "false",
            "___GODOT_ENSURE_CROSSORIGIN_ISOLATION_HEADERS___": "true",
        }
        subst_dict_sizes = dict(subst_dict)
        subst_dict_sizes["___GODOT_EDITOR_FILESIZES___"] = "${GODOT_WEB_FILESIZES()}"
        html = env.Substfile(target="#bin/godot${PROGSUFFIX}.html", source=html, SUBST_DICT=subst_dict_sizes)
        env.Depends(html, wasm)
        in_files.append(html)
        out_files.append(zip_dir.File(binary_name + ".html"))
        iframe = env.Textfile(
            target="#bin/godot${PROGSUFFIX}.iframe.html",
            source='<!DOCTYPE html>\n<html lang="en"><head><title></title></head></html>',
        )
        in_files.append(iframe)
        out_files.append(zip_dir.File(binary_name + ".iframe.html"))
        # And logo/favicon
        in_files.append("#misc/dist/html/logo.svg")
        out_files.append(zip_dir.File("logo.svg"))
        in_files.append("#misc/logo/icon.png")
        out_files.append(zip_dir.File("favicon.png"))
        # PWA
        service_worker = env.Substfile(
            target="#bin/godot${PROGSUFFIX}.service.worker.js",
            source=service_worker,
            SUBST_DICT=subst_dict,
        )
        in_files.append(service_worker)
        out_files.append(zip_dir.File("service.worker.js"))
        in_files.append("#misc/dist/html/manifest.json")
        out_files.append(zip_dir.File("manifest.json"))
        in_files.append("#misc/dist/html/offline.html")
        out_files.append(zip_dir.File("offline.html"))
        in_files.append("#thirdparty/fonts/Inter_Regular.woff2")
        out_files.append(zip_dir.File("inter-regular.woff2"))
        in_files.append("#thirdparty/fonts/Inter_Bold.woff2")
        out_files.append(zip_dir.File("inter-bold.woff2"))
    else:
        # HTML
        in_files.append("#misc/dist/html/full-size.html")
        out_files.append(zip_dir.File(binary_name + ".html"))
        in_files.append(service_worker)
        out_files.append(zip_dir.File(binary_name + ".service.worker.js"))
        in_files.append("#misc/dist/html/offline-export.html")
        out_files.append(zip_dir.File("godot.offline.html"))

    zip_files = env.NoCache(env.InstallAs(out_files, in_files))
    env.NoCache(
        env.Zip(
            "#bin/godot",
            zip_files,
            ZIPROOT=zip_dir,
            ZIPSUFFIX="${PROGSUFFIX}${ZIPSUFFIX}",
        )
    )


def get_template_zip_path(env):
    return "#bin/.web_zip"


def add_js_libraries(env, libraries):
    env.Append(JS_LIBS=env.File(libraries))


def add_js_pre(env, js_pre):
    env.Append(JS_PRE=env.File(js_pre))


def add_js_post(env, js_post):
    env.Append(JS_POST=env.File(js_post))


def add_js_externs(env, externs):
    env.Append(JS_EXTERNS=env.File(externs))
