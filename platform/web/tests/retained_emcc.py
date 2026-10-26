#!/usr/bin/env python3
"""Retain Python SDK cleanup during real Emscripten integration tests.

The SDK and evidence roots are explicit. No installed SDK file is modified.
Native executable internals are outside this Python guard's coverage.
"""

import argparse
import hashlib
import json
import os
import re
import runpy
import shlex
import shutil
import sys
import tempfile
import uuid
from pathlib import Path

ROLES = ("emcc", "em++", "emar", "emranlib")
# These are the audited 6.0.12 sources, including every overridden cleanup API.
SDK_HASHES = {
    "tools/emscripten.py": "3e1269d89b0435a935a031ac473b3a69597b2272bcd90826150b9703e54532b7",
    "tools/system_libs.py": "90039c40ebf3bf222a26f4f737c3ba97625b6849682df6f90fd1ee9e1bf68050",
    "emcc.py": "5ccd3b66c9433389b0338706182197340bfdf241777cc8985821e7d150818e46",
    "em++.py": "cc8a07455816f0091661051e74164718aa62eec98645af7dfae358af0e289921",
    "emar.py": "59737bfe4477d2af383ed6e864d3803094ef8856b1b4272a10b0b2667ab52a08",
    "emranlib.py": "5fb6d51a64c7c47fbc1dac6a7fe507ecb2a6abf8893a94bb948a7ade595b96d7",
    "tools/shared.py": "049b1b670be3267af9ab4615576ccdfe6e79c324d6d96d0132f4424ce90b6737",
    "tools/tempfiles.py": "ab809e34e0cb4ba9d88c8ed6974f9bc7961c5aa6db8bfb25f7852ad3002e196d",
    "tools/utils.py": "4283c38eb5045b13660204926aea00d29e709d29875d9d3b50e413652283cdf9",
    "tools/config.py": "bf4ce2ded4889be895984b8038ffe3dedbeaf23d641d88c8b0504bc16ef66c87",
    "tools/cache.py": "fefdfe7baa5555d577275df2d6956b71d4a276763d5cc679701d92ac4bb2bcad",
    "tools/filelock.py": "024d4ee13c58df51d20d9fdc4efca13a9114f9f15ff77dcccc5ad7b686032127",
    "tools/link.py": "c66a886b1fba2ed583e1a355208a6e36af9989534d8ae1ae0f0536fc5834ae14",
    "tools/building.py": "3b4371b619b1ba2f797db5b86e7007080af5fc2e63256caab0a32cedb5394e4f",
    "src/lib/libdylink.js": "13c0b7f50028f6dd96d6a73fa236a613401cf0f670cdf65b501a8c790e6fbfd2",
    "src/lib/libaddfunction.js": "56e587c41a15a2705994e9bfd867bcb48a2d9fda50d177ad206f70525975ebc1",
    "src/lib/libcore.js": "31275fdc42ba8a322ed91ada33d3c17cd449c2e9011dd9c9091ef5039d6fce86",
    "src/lib/libpthread.js": "de9c71c105acf52d2f2f31a9659ae8071454815d47b6110403fb345732eb475a",
}


def digest(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def existing_directory(value):
    path = Path(value)
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("an existing absolute directory is required: " + str(value))
    return path.resolve()


def sdk_sources(sdk_root):
    sdk = existing_directory(sdk_root)
    version_file = sdk / "emscripten-version.txt"
    version = json.loads(version_file.read_text())
    if version != "6.0.12":
        raise ValueError("retained compiler requires audited Emscripten 6.0.12")
    sources = {str(version_file): digest(version_file)}
    for relative, expected in SDK_HASHES.items():
        path = sdk / relative
        actual = digest(path)
        if actual != expected:
            raise ValueError("Emscripten source changed; re-audit retention first: " + str(path))
        sources[str(path)] = actual
    return sdk, version, sources


def write_json(path, value):
    with Path(path).open("x", encoding="utf-8") as stream:
        json.dump(value, stream, indent=2)
        stream.write("\n")


def prepare_toolchain(sdk_root, retention_root, python=None):
    """Create immutable launcher provenance; return nonsecret child overrides."""
    if os.name != "posix":
        raise ValueError("the retained test launchers require a POSIX host")
    sdk, version, sources = sdk_sources(sdk_root)
    parent = existing_directory(retention_root)
    interpreter = Path(python or sys.executable)
    if not interpreter.is_absolute() or not interpreter.is_file():
        raise ValueError("Python must be an absolute executable path")
    helper = Path(__file__).resolve()
    bundle = parent / ("compiler-" + uuid.uuid4().hex[:12])
    bundle.mkdir(mode=0o700)
    commands = bundle / "commands"
    commands.mkdir(mode=0o700)
    launchers = {}
    for role in ROLES:
        path = bundle / role
        argv = [
            str(interpreter),
            str(helper),
            "run",
            "--sdk-root",
            str(sdk),
            "--bundle-root",
            str(bundle),
            "--role",
            role,
            "--",
        ]
        with path.open("x", encoding="utf-8") as stream:
            stream.write("#!/bin/sh\nexec " + shlex.join(argv) + ' "$@"\n')
        path.chmod(0o700)
        launchers[role] = str(path)
        sources[str(path)] = digest(path)
    sources[str(helper)] = digest(helper)
    environment = {
        "EMCC_DEBUG_SAVE": "1",
        "EMCC_DEBUG": "0",
        "EMCC_TEMP_DIR": str(commands),
        "TMPDIR": str(commands),
        "TEMP": str(commands),
        "TMP": str(commands),
    }
    manifest = bundle / "manifest.json"
    result = {
        "version": 1,
        "sdkRoot": str(sdk),
        "sdkVersion": version,
        "retentionRoot": str(parent),
        "bundleRoot": str(bundle),
        "commandRoot": str(commands),
        "manifest": str(manifest),
        "launchers": launchers,
        "environment": environment,
        "sourceHashes": sources,
        "nativeBinaryInternalCleanupGuarded": False,
    }
    write_json(manifest, result)
    return result


def check_source_hashes(manifest):
    for path, expected in manifest["sourceHashes"].items():
        if digest(path) != expected:
            raise ValueError("compiler input changed: " + path)


def run_compiler(sdk_root, bundle_root, role, arguments):
    sdk, _, _ = sdk_sources(sdk_root)
    bundle = existing_directory(bundle_root)
    manifest = json.loads((bundle / "manifest.json").read_text())
    if manifest["sdkRoot"] != str(sdk) or manifest["bundleRoot"] != str(bundle) or role not in ROLES:
        raise ValueError("compiler bundle/role mismatch")
    check_source_hashes(manifest)
    existing_directory(manifest["retentionRoot"])
    command = existing_directory(manifest["commandRoot"]) / ("command-" + uuid.uuid4().hex[:12])
    command.mkdir(mode=0o700)
    scratch = command / "scratch"
    scratch.mkdir(mode=0o700)
    log = command / "retentions.jsonl"

    def record(value):
        with log.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"pid": os.getpid(), **value}, sort_keys=True) + "\n")

    cache_root = Path(os.environ.get("EM_CACHE", str(sdk / "cache"))).resolve()

    def retain(operation, path, *args, **kwargs):
        if kwargs.get("dir_fd") is not None or isinstance(path, int):
            record({"operation": operation, "status": "REFUSED", "path": repr(path)})
            raise RuntimeError("descriptor-relative cleanup is not supported")
        requested = Path(os.fsdecode(path)).absolute()
        resolved = requested.resolve()
        in_owned_scratch = resolved == scratch or scratch in resolved.parents
        # Audited filelock.py releases flock before closing it. Keeping these
        # exact lock pathnames does not prevent the real unlock/close operations.
        cache_lock = resolved in (
            cache_root / "cache.lock",
            cache_root / "symbol_lists.lock",
            cache_root / "js_output.lock",
        )
        symbol_lock = (
            resolved.parent == cache_root / "symbol_lists"
            and re.fullmatch(r"[0-9a-f]{40}\.json\.lock", resolved.name) is not None
        )
        javascript_lock = (
            resolved.parent == cache_root / "js_output"
            and re.fullmatch(r"[0-9a-f]{40}\.js\.lock", resolved.name) is not None
        )
        known_lock = operation == "os.unlink" and (cache_lock or symbol_lock or javascript_lock)
        # SDK 6 system_libs.Library.do_build keeps objects under cache/build
        # instead of the per-command temporary directory. Its non-Ninja branch
        # requests removal of the completed *-tmp directory. Retain that exact
        # class of SDK-owned build directory too; never execute the removal.
        system_library_build = (
            operation == "tools.utils.delete_dir"
            and (cache_root / "build") in resolved.parents
            and resolved.name.endswith("-tmp")
            and resolved.is_dir()
        )
        # create_lib_emar unconditionally removes its destination before ar.
        # A missing cache archive needs no deletion; refuse to replace an
        # existing one so retained evidence cannot be overwritten unnoticed.
        missing_library_archive = (
            operation == "tools.utils.delete_file"
            and (cache_root / "sysroot" / "lib") in resolved.parents
            and resolved.suffix == ".a"
            and not os.path.lexists(requested)
        )
        allowed = in_owned_scratch or known_lock or system_library_build or missing_library_archive
        item = {
            "operation": operation,
            "path": str(requested),
            "resolved": str(resolved),
            "exists": os.path.lexists(requested),
            "status": "RETAINED" if allowed else "REFUSED",
        }
        if requested.is_file() and not requested.is_symlink():
            item.update(bytes=requested.stat().st_size, sha256=digest(requested))
        record(item)
        if not allowed:
            raise RuntimeError("cleanup outside approved compiler paths: " + str(requested))

    # Never keep or invoke an original deletion callable. Install before SDK import.
    os.remove = lambda path, *args, **kwargs: retain("os.remove", path, *args, **kwargs)
    os.unlink = lambda path, *args, **kwargs: retain("os.unlink", path, *args, **kwargs)
    os.rmdir = lambda path, *args, **kwargs: retain("os.rmdir", path, *args, **kwargs)
    shutil.rmtree = lambda path, *args, **kwargs: retain("shutil.rmtree", path, *args, **kwargs)
    os.environ.update({
        "EMCC_DEBUG_SAVE": "1",
        "EMCC_DEBUG": "0",
        "EMCC_TEMP_DIR": str(scratch),
        "TMPDIR": str(scratch),
        "TMP": str(scratch),
        "TEMP": str(scratch),
    })
    # Avoid CPython's default-tempdir create/unlink probe, including in SDK helpers.
    tempfile.tempdir = str(scratch)
    record({
        "operation": "bootstrap",
        "role": role,
        "argv": arguments,
        "scratch": str(scratch),
        "EMCC_DEBUG_SAVE": "1",
        "nativeChildCleanupGuarded": False,
    })
    sys.path.insert(0, str(sdk))
    from tools import shared, utils

    cache_root = Path(shared.config.CACHE).resolve()
    utils.delete_file = lambda path: retain("tools.utils.delete_file", path)
    utils.delete_dir = lambda path: retain("tools.utils.delete_dir", path)
    for attribute, tool_role in (("EMCC", "emcc"), ("EMXX", "em++"), ("EMAR", "emar"), ("EMRANLIB", "emranlib")):
        setattr(shared, attribute, manifest["launchers"][tool_role])
    original_exec = shared.exec_process

    def native_exec(argv):
        # COMPILE_ONLY and archive roles replace Python on POSIX: finally cannot run.
        record({"operation": "native-exec", "role": role, "argv": argv})
        return original_exec(argv)

    shared.exec_process = native_exec
    record({"operation": "sdk-guard-ready", "DEBUG_SAVE": shared.DEBUG_SAVE, "cacheRoot": str(cache_root)})
    real = sdk / (role + ".py")
    sys.argv = [str(real), *arguments]
    try:
        runpy.run_path(str(real), run_name="__main__")
    finally:
        record({"operation": "driver-return", "role": role})


def audit_toolchain(bundle_root):
    """Audit retained receipts; the caller also checks subprocess exit statuses."""
    bundle = existing_directory(bundle_root)
    manifest = json.loads((bundle / "manifest.json").read_text())
    check_source_hashes(manifest)
    command_root = existing_directory(manifest["commandRoot"])
    command_dirs = sorted(path for path in command_root.iterdir() if path.is_dir() and path.name.startswith("command-"))
    if not command_dirs:
        raise ValueError("compiler audit has no command receipts")
    commands = []
    retained = []
    for directory in command_dirs:
        path = directory / "retentions.jsonl"
        if not path.is_file():
            raise ValueError("compiler command is missing its receipt: " + str(directory))
        records = [json.loads(line) for line in path.read_text().splitlines()]
        bootstrap = next((item for item in records if item["operation"] == "bootstrap"), None)
        ready = next((item for item in records if item["operation"] == "sdk-guard-ready"), None)
        completed = any(item["operation"] in ("driver-return", "native-exec") for item in records)
        if (
            not bootstrap
            or bootstrap["EMCC_DEBUG_SAVE"] != "1"
            or not ready
            or ready["DEBUG_SAVE"] != 1
            or not completed
        ):
            raise ValueError("incomplete compiler guard receipt: " + str(path))
        for item in records:
            if item.get("status") == "REFUSED":
                raise ValueError("compiler cleanup was refused; inspect " + str(path))
            if item.get("status") == "RETAINED":
                if item.get("exists"):
                    if not os.path.lexists(item["path"]):
                        raise ValueError("retained compiler path is missing: " + item["path"])
                    if "sha256" in item and digest(item["path"]) != item["sha256"]:
                        raise ValueError("retained compiler file changed: " + item["path"])
                retained.append(item)
        commands.append({
            "receipt": str(path),
            "role": bootstrap["role"],
            "completion": "native-exec"
            if any(item["operation"] == "native-exec" for item in records)
            else "driver-return",
        })
    return {
        "passed": True,
        "bundleRoot": str(bundle),
        "sourceHashesUnchanged": True,
        "commands": commands,
        "retainedRequests": retained,
        "unknownRemovalRequests": [],
        "nativeBinaryInternalCleanupGuarded": False,
        "scope": "Python SDK cleanup only; caller must require successful compiler exit codes",
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    prepare = subparsers.add_parser("prepare")
    prepare.add_argument("--sdk-root", required=True)
    prepare.add_argument("--retention-root", required=True)
    run = subparsers.add_parser("run")
    run.add_argument("--sdk-root", required=True)
    run.add_argument("--bundle-root", required=True)
    run.add_argument("--role", choices=ROLES, required=True)
    run.add_argument("arguments", nargs=argparse.REMAINDER)
    audit = subparsers.add_parser("audit")
    audit.add_argument("bundle_root")
    args = parser.parse_args(argv)
    if args.command == "prepare":
        print(json.dumps(prepare_toolchain(args.sdk_root, args.retention_root), indent=2))
    elif args.command == "audit":
        print(json.dumps(audit_toolchain(args.bundle_root), indent=2))
    else:
        arguments = args.arguments[1:] if args.arguments[:1] == ["--"] else args.arguments
        run_compiler(args.sdk_root, args.bundle_root, args.role, arguments)


if __name__ == "__main__":
    main()
