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
# These are the audited 4.0.19 sources, including every overridden cleanup API.
SDK_HASHES = {
    "emcc.py": "c7dcb1d05a3eac05269a9db175d3adfa1cb30ae427bf7fb7889cc7cf4203afcd",
    "em++.py": "e71423cc294141b49ef763e9d581232315dd5568ae75e595441072861574645b",
    "emar.py": "9ba9714f04b1448a355c9fd2f3d0e5a1e6a3d40bd5a59056845b147f24f3afd7",
    "emranlib.py": "896336b6ab18f39c2f0674f953b2ec8aa9d3e7118819133540e2d4e5e9613500",
    "tools/shared.py": "4ec393538070c16784e484b6e45479f36f8566f855faba206d11eaa9bce3c2e8",
    "tools/tempfiles.py": "a542ddbf6412512f9de275b049035edb7f6c787cd756d9ca66cc073f32be0e79",
    "tools/utils.py": "e35a669cb2d6b147d6ff1ba775b26e9e80f3b640f67517a20e651e876324857b",
    "tools/config.py": "bbae1a38c95b256a20773d0a310276b69672085d9e38b5ceaad650a8180ad9f9",
    "tools/cache.py": "bd5fb47d69dc787f44f0ad0771e5b7b7097f01f4d4181ed66b306b82493fe66c",
    "tools/filelock.py": "024d4ee13c58df51d20d9fdc4efca13a9114f9f15ff77dcccc5ad7b686032127",
    "tools/link.py": "a6b6dc029ae8de6f06b8fa912ad08cca08a15da0424aa2b3afbfe567f10352bd",
    "tools/building.py": "9b35e0c212f0be826e32972a122c82515122d2aa991d248ad5737d429bfa393f",
    "src/lib/libdylink.js": "b027bf4d902510b4fe2a9533f8ce550a411cb631c499239e63a1a8f9e91b0ec8",
    "src/lib/libaddfunction.js": "0395a4ab5b9d4983846842189bc868aaf8bfe41efc873b98a5866620d5e85951",
    "src/lib/libcore.js": "35be46812356a76169be47ed33882903de4fdbc91799aad8e4f46905891a08fb",
    "src/lib/libpthread.js": "153c40ebaa043a4a1c4583605c79bbca0c770ac1f3625bb3fa6312e1b756bb66",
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
    version = version_file.read_text().strip()
    if version not in ("4.0.19", "4.0.19-git"):
        raise ValueError("retained compiler requires audited Emscripten 4.0.19")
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
        cache_lock = resolved in (cache_root / "cache.lock", cache_root / "symbol_lists.lock")
        symbol_lock = (
            resolved.parent == cache_root / "symbol_lists"
            and re.fullmatch(r"[0-9a-f]{40}\.json\.lock", resolved.name) is not None
        )
        known_lock = operation == "os.unlink" and (cache_lock or symbol_lock)
        allowed = in_owned_scratch or known_lock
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
