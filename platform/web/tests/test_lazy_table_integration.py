#!/usr/bin/env python3
"""Compile and run real Emscripten main/side modules through the production ABI.

Use an existing pinned Emscripten 6.0.12 SDK and evidence parent:
  python3 platform/web/tests/test_lazy_table_integration.py \
    --sdk-root /absolute/path/to/emscripten --output-parent /existing/evidence \
    --closure

The repository's retained_emcc helper creates fresh recursive compiler launchers
and preserves Python SDK cleanup requests. Native tool internals are outside that
guard's scope. This harness never invokes the stock compiler launcher directly.

Outputs, command logs and failed attempts are retained in a fresh temporary
directory. This harness deliberately performs no cleanup or deletion.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path

import retained_emcc

WEB = Path(__file__).resolve().parents[1]
FIXTURES = WEB / "tests" / "lazy_table_fixture"


def run(command, directory, label, timeout=180, environment=None):
    started = time.monotonic()
    try:
        result = subprocess.run(
            command, cwd=directory, capture_output=True, text=True, timeout=timeout, env=environment
        )
    except subprocess.TimeoutExpired as error:
        for stream in ("stdout", "stderr"):
            captured = getattr(error, stream) or ""
            if isinstance(captured, bytes):
                captured = captured.decode(errors="replace")
            (directory / f"{label}.{stream}.log").write_text(captured)
        (directory / f"{label}.command.json").write_text(
            json.dumps({"argv": command, "timedOut": True, "seconds": time.monotonic() - started}, indent=2) + "\n"
        )
        raise RuntimeError(f"{label} timed out; captured output retained in {directory}") from error
    (directory / f"{label}.stdout.log").write_text(result.stdout)
    (directory / f"{label}.stderr.log").write_text(result.stderr)
    (directory / f"{label}.command.json").write_text(
        json.dumps({"argv": command, "exitCode": result.returncode, "seconds": time.monotonic() - started}, indent=2)
        + "\n"
    )
    if result.returncode:
        raise RuntimeError(f"{label} failed ({result.returncode}):\n{result.stdout}\n{result.stderr}")
    return result.stdout


def uint(data, offset):
    value = 0
    for shift in range(0, 35, 7):
        byte = data[offset]
        offset += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, offset
    raise ValueError("invalid fixture LEB")


def encoded_uint(value):
    result = bytearray()
    while value >= 128:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def install_original_start(data, export_name):
    """Add a start to the fixture input, independently of the production transform.

    Emscripten normally exports __wasm_call_ctors rather than emitting a Wasm
    start. Installing a real compiled ()->() function here exercises the much
    earlier instantiation boundary, before Emscripten establishes pthread TLS.
    """
    assert data[:8] == b"\0asm\1\0\0\0"
    offset = 8
    sections = []
    function = None
    original_start = None
    empty_type = None
    imported_functions = 0
    defined_functions = 0
    while offset < len(data):
        section_id = data[offset]
        size, payload = uint(data, offset + 1)
        end = payload + size
        assert end <= len(data)
        sections.append((section_id, data[payload:end]))
        if section_id == 1:
            count, position = uint(data, payload)
            for type_index in range(count):
                assert data[position] == 0x60
                arguments, position = uint(data, position + 1)
                position += arguments
                results, position = uint(data, position)
                position += results
                if not arguments and not results:
                    empty_type = type_index
        if section_id == 2:
            count, position = uint(data, payload)
            for _ in range(count):
                for _ in range(2):
                    length, position = uint(data, position)
                    position += length
                kind = data[position]
                position += 1
                if kind == 0:
                    imported_functions += 1
                    _, position = uint(data, position)
                elif kind in (1, 2):
                    if kind == 1:
                        position += 1
                    flags, position = uint(data, position)
                    _, position = uint(data, position)
                    if flags & 1:
                        _, position = uint(data, position)
                elif kind == 3:
                    position += 2
                else:
                    raise ValueError(f"unexpected fixture import kind {kind}")
        if section_id == 3:
            defined_functions, _ = uint(data, payload)
        if section_id == 8:
            original_start, position = uint(data, payload)
            assert position == end
        if section_id == 7:
            count, position = uint(data, payload)
            for _ in range(count):
                length, position = uint(data, position)
                name = data[position : position + length].decode()
                position += length
                kind = data[position]
                index, position = uint(data, position + 1)
                if name == export_name:
                    assert kind == 0
                    function = index
        offset = end
    assert function is not None and empty_type is not None, export_name
    wrapper = b"\x00"
    if original_start is not None:
        wrapper += b"\x10" + encoded_uint(original_start)
    wrapper += b"\x10" + encoded_uint(function) + b"\x0b"
    body = encoded_uint(imported_functions + defined_functions)
    start = b"\x08" + encoded_uint(len(body)) + body
    output = bytearray(data[:8])
    inserted = False
    for section_id, section in sections:
        if section_id == 8:
            continue
        if not inserted and section_id in (9, 12, 10, 11):
            output.extend(start)
            inserted = True
        if section_id in (3, 10):
            count, position = uint(section, 0)
            extra = encoded_uint(empty_type) if section_id == 3 else encoded_uint(len(wrapper)) + wrapper
            section = encoded_uint(count + 1) + section[position:] + extra
        output.extend(bytes([section_id]) + encoded_uint(len(section)) + section)
    assert inserted
    return bytes(output)


def check_reports(stdout):
    reports = [
        json.loads(line.removeprefix("LAZY_REPORT ")) for line in stdout.splitlines() if line.startswith("LAZY_REPORT ")
    ]
    assert len(reports) == 3, stdout
    main, first, reused = sorted(reports, key=lambda report: report["generation"])
    assert [report["visit"] for report in (main, first, reused)] == [1, 1, 2], (
        "the second pthread must reuse the same Worker realm"
    )
    for report in reports:
        assert report["engine"] == report["got"] == report["symbol"] != 0
        assert report["neverNull"] and report["slotZeroNull"]
        assert report["stats"]["bitmap"] > 0, "bitmap must activate only after TLS readiness"
        ranges = report["stats"]["ranges"]
        assert len(ranges) == 3, "main plus both side modules must register"
        assert len([entry for entry in ranges if entry["count"] > 0]) == 2
        assert all(report["dynamicIndex"] != entry["fillSlot"] for entry in ranges)
        assert all(not (entry["base"] <= report["dynamicIndex"] < entry["base"] + entry["count"]) for entry in ranges)
        assert sum(entry["filled"] for entry in ranges) > 0
    assert main["mainBefore"] and main["workerBefore"] and not main["mainNull"] and main["workerNull"]
    assert first["mainBefore"] and first["workerBefore"] and first["mainNull"] and not first["workerNull"]
    assert reused["mainBefore"] and not reused["workerBefore"] and reused["mainNull"] and not reused["workerNull"]
    assert main["stats"]["bitmap"] != first["stats"]["bitmap"], "main and Worker need disjoint bits in shared memory"
    assert first["stats"]["bitmap"] == reused["stats"]["bitmap"], "Worker-owned bitmap must survive pthread TLS reset"
    for name in ("engine", "mainOnly", "workerOnly", "never", "extension"):
        assert main[name] == first[name] == reused[name], f"cross-thread address identity failed: {name}"
    assert "LAZY_DEBUG_NULL_ASSERTION " in stdout
    after = [
        json.loads(line.removeprefix("LAZY_MAIN_AFTER "))
        for line in stdout.splitlines()
        if line.startswith("LAZY_MAIN_AFTER ")
    ]
    assert len(after) == 1 and after[0]["bitmap"] == main["stats"]["bitmap"]
    late = [
        json.loads(line.removeprefix("LAZY_LATE_MODULE "))
        for line in stdout.splitlines()
        if line.startswith("LAZY_LATE_MODULE ")
    ]
    assert len(late) == 1 and late[0]["future"] == late[0]["index"]
    assert len(late[0]["stats"]["ranges"]) == 4
    assert "LAZY_INTEGRATION_PASS" in stdout
    return reports


def build_variant(args, output, variant, transformer):
    directory = output / variant
    directory.mkdir()
    optimization = "-O1" if variant == "debug" else "-O2"
    common = [args.emcc, "-pthread", optimization, "-g2"]
    for name in ("engine", "extension", "late"):
        raw = directory / f"{name}.raw.wasm"
        run(
            common + ["-sSIDE_MODULE=2", "-Wl,-Bsymbolic", str(FIXTURES / f"{name}.cpp"), "-o", str(raw)],
            directory,
            f"compile-{name}",
            environment=args.compiler_environment,
        )
        binary = raw.read_bytes()
        if name == "engine":
            binary = install_original_start(binary, "fixture_original_start")
            (directory / "engine.with-original-start.wasm").write_bytes(binary)
        transformed, metadata = transformer.transform(binary, "side")
        (directory / f"{name}.wasm").write_bytes(transformed)
        (directory / f"{name}.metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")
    command = common + [
        "--no-entry",
        "-sMAIN_MODULE=1",
        "-sMODULARIZE=1",
        "-sEXPORT_NAME=createLazyFixture",
        "-sENVIRONMENT=node",
        "-sPTHREAD_POOL_SIZE=1",
        "-sPTHREAD_POOL_SIZE_STRICT=2",
        "-sNO_EXIT_RUNTIME=1",
        "-sALLOW_TABLE_GROWTH=1",
        "-sINITIAL_MEMORY=33554432",
        "-sMAXIMUM_MEMORY=33554432",
        "-sSTACK_SIZE=1048576",
        "-sASSERTIONS=2",
        '-sEXPORTED_RUNTIME_METHODS=["addFunction","removeFunction"]',
        "--js-library",
        str(WEB / "js" / "libs" / "library_godot_lazy_table.js"),
        str(FIXTURES / "main.cpp"),
        str(WEB / "lazy_function_table.cpp"),
        str(directory / "engine.wasm"),
        str(directory / "extension.wasm"),
        "-o",
        str(directory / "main.cjs"),
    ]
    if variant == "debug":
        command.append("--profiling-funcs")
    if args.closure:
        command += ["--closure", "1"]
    run(command, directory, "compile-main", environment=args.compiler_environment)
    main = directory / "main.wasm"
    transformed, metadata = transformer.transform(main.read_bytes(), "main")
    (directory / "main.raw.wasm").write_bytes(main.read_bytes())
    main.write_bytes(transformed)
    (directory / "main.metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")
    stdout = run([args.node, str(FIXTURES / "run.mjs"), str(directory / "main.cjs")], directory, "run", timeout=120)
    reports = check_reports(stdout)
    (directory / "reports.json").write_text(json.dumps(reports, indent=2) + "\n")
    return {"variant": variant, "directory": str(directory), "reports": reports}


def check_mixed_reports(stdout, mode):
    reports = [
        json.loads(line.removeprefix("MIXED_REPORT "))
        for line in stdout.splitlines()
        if line.startswith("MIXED_REPORT ")
    ]
    assert len(reports) == 2, stdout
    main, worker = sorted(reports, key=lambda report: report["phase"])
    assert [main["phase"], worker["phase"]] == [0, 1]
    assert not main["isPthread"] and worker["isPthread"]
    assert main["pointer"] == worker["pointer"] != 0
    assert main["extensionPointer"] == worker["extensionPointer"] != 0
    for report in reports:
        assert report["mode"] == mode
        assert report["coldBefore"] == (mode != 0)
        # Guarded mode retains the extension's own ordinary active segment.
        assert report["extensionColdBefore"] == (mode == 3)
        if mode == 1:
            assert report["result"] is None and report["errorName"] == "RuntimeError"
            assert re.search(r"null function|signature mismatch|uninitialized|table", report["error"], re.I)
            assert "extension" in report["errorStack"].lower()
            assert report["coldAfter"], "unguarded eager extension must leave the lazy target unfilled"
        else:
            assert report["error"] is None and report["result"] == 42
            assert not report["coldAfter"]
        if mode == 0:
            assert report["stats"] is None
        else:
            assert report["stats"]["bitmap"] > 0
            assert len(report["stats"]["ranges"]) == (3 if mode == 3 else 2)
            engine = next(entry for entry in report["stats"]["ranges"] if entry["base"] == report["pointer"])
            assert engine["count"] == 1 and engine["filled"] == (0 if mode == 1 else 1)
    if mode:
        assert main["stats"]["bitmap"] != worker["stats"]["bitmap"]
    assert "MIXED_INTEGRATION_PASS" in stdout
    return reports


def build_mixed_variant(args, output, variant, transformer):
    directory = output / f"{variant}-mixed"
    directory.mkdir()
    fixtures = FIXTURES / "mixed"
    optimization = "-O1" if variant == "debug" else "-O2"
    common = [args.emcc, "-pthread", optimization, "-g2"]
    raw = {}
    for name in ("engine", "extension"):
        path = directory / f"{name}.raw.wasm"
        run(
            common + ["-sSIDE_MODULE=2", "-Wl,-Bsymbolic", str(fixtures / f"{name}.cpp"), "-o", str(path)],
            directory,
            f"compile-{name}",
            environment=args.compiler_environment,
        )
        raw[name] = path.read_bytes()
    # The same raw modules/source feed all four profiles. In particular the
    # counterexample uses the byte-identical extension from the eager control.
    profiles = ("eager", "mixed-unsafe", "guarded", "lazy")
    results = []
    for mode, profile in enumerate(profiles):
        case = directory / profile
        case.mkdir()
        for name in ("engine", "extension"):
            data = raw[name]
            role = None
            if mode and name == "engine":
                role = "side"
            elif name == "extension" and mode in (2, 3):
                role = "guarded-side" if mode == 2 else "side"
            if role:
                data, metadata = transformer.transform(data, role)
                assert metadata["version"] == 1 and metadata["role"] == "side" and metadata["count"] == 1
                if name == "extension":
                    assert metadata["guardedSites"] == 1
                (case / f"{name}.metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")
            (case / f"{name}.wasm").write_bytes(data)
        command = common + [
            "--no-entry",
            "-sMAIN_MODULE=1",
            "-sMODULARIZE=1",
            "-sEXPORT_NAME=createMixedFixture",
            "-sENVIRONMENT=node",
            "-sPTHREAD_POOL_SIZE=1",
            "-sPTHREAD_POOL_SIZE_STRICT=2",
            "-sNO_EXIT_RUNTIME=1",
            "-sALLOW_TABLE_GROWTH=1",
            "-sINITIAL_MEMORY=33554432",
            "-sSTACK_SIZE=1048576",
            "-sASSERTIONS=2",
        ]
        if mode:
            command += [
                "--js-library",
                str(WEB / "js" / "libs" / "library_godot_lazy_table.js"),
                str(WEB / "lazy_function_table.cpp"),
                '-sDEFAULT_LIBRARY_FUNCS_TO_INCLUDE=["__breaka_lazy_register","__breaka_lazy_fill"]',
            ]
        command += [
            str(fixtures / "main.cpp"),
            str(case / "engine.wasm"),
            str(case / "extension.wasm"),
            "-o",
            str(case / "main.cjs"),
        ]
        if variant == "debug":
            command.append("--profiling-funcs")
        if args.closure:
            command += ["--closure", "1"]
        run(command, case, "compile-main", environment=args.compiler_environment)
        if mode:
            path = case / "main.wasm"
            (case / "main.raw.wasm").write_bytes(path.read_bytes())
            transformed, metadata = transformer.transform(path.read_bytes(), "main")
            path.write_bytes(transformed)
            (case / "main.metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")
        stdout = run(
            [args.node, str(fixtures / "run.mjs"), str(case / "main.cjs"), str(mode)], case, "run", timeout=120
        )
        reports = check_mixed_reports(stdout, mode)
        (case / "reports.json").write_text(json.dumps(reports, indent=2) + "\n")
        results.append({"profile": profile, "reports": reports})
        print(f"PASS: {variant} {profile} main and pthread cold-callback control", flush=True)
    assert (
        (directory / "eager/extension.wasm").read_bytes()
        == raw["extension"]
        == (directory / "mixed-unsafe/extension.wasm").read_bytes()
    )
    assert (
        (directory / "mixed-unsafe/engine.wasm").read_bytes()
        == (directory / "guarded/engine.wasm").read_bytes()
        == (directory / "lazy/engine.wasm").read_bytes()
    )
    result = {
        "variant": variant,
        "suite": "mixed",
        "directory": str(directory),
        "rawExtensionSha256": hashlib.sha256(raw["extension"]).hexdigest(),
        "profiles": results,
    }
    (directory / "controls.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--sdk-root", type=Path, required=True, help="existing absolute Emscripten 6.0.12 SDK directory"
    )
    parser.add_argument("--node", default=shutil.which("node") or "node")
    parser.add_argument("--variant", choices=("debug", "release", "both"), default="both")
    parser.add_argument("--suite", choices=("lazy", "mixed", "all"), default="all")
    parser.add_argument("--closure", action="store_true")
    parser.add_argument(
        "--output-parent", type=Path, required=True, help="existing absolute parent for retained outputs"
    )
    args = parser.parse_args()
    if not args.sdk_root.is_absolute() or not args.sdk_root.is_dir():
        parser.error("--sdk-root must name an existing absolute Emscripten 6.0.12 SDK directory")
    if not args.output_parent.is_absolute() or not args.output_parent.is_dir():
        parser.error("--output-parent must name an existing absolute directory")
    # Avoid tempfile.gettempdir()/default mkdtemp: CPython probes directories
    # by creating and unlinking a file before returning its default directory.
    output = args.output_parent.resolve() / ("godot-lazy-table-integration-" + uuid.uuid4().hex[:12])
    output.mkdir()
    print(f"Evidence directory: {output}", flush=True)
    retention_root = output / "compiler-retention"
    retention_root.mkdir()
    toolchain = retained_emcc.prepare_toolchain(args.sdk_root, retention_root)
    args.emcc = str(toolchain["launchers"]["em++"])
    args.compiler_environment = {**os.environ, **toolchain["environment"]}
    # The subprocess environment may contain credentials. Record only the
    # helper's explicit provenance, never a copy of the ambient environment.
    provenance = {key: value for key, value in toolchain.items() if key != "environment"}
    (output / "toolchain.json").write_text(json.dumps(provenance, indent=2) + "\n")
    sources = [
        Path(__file__).resolve(),
        WEB / "tools" / "lazy_table.py",
        WEB / "js" / "libs" / "library_godot_lazy_table.js",
        WEB / "lazy_function_table.cpp",
        WEB / "lazy_function_table.h",
        WEB / "README.md",
        Path(toolchain["manifest"]),
        *[Path(path) for path in toolchain["sourceHashes"]],
        *[Path(path) for path in toolchain["launchers"].values()],
        *sorted(path for path in FIXTURES.rglob("*") if path.is_file()),
    ]
    source_hashes = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in sources}
    (output / "source-manifest.json").write_text(json.dumps(source_hashes, indent=2) + "\n")
    version = run([args.emcc, "--version"], output, "compiler-version", environment=args.compiler_environment)
    if not re.search(r"\b6\.0\.12(?:\D|$)", version):
        parser.error("this ABI qualification requires pinned Emscripten 6.0.12")
    (output / "toolchain.txt").write_text(version)
    spec = importlib.util.spec_from_file_location("lazy_table", WEB / "tools" / "lazy_table.py")
    transformer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transformer)
    variants = ("debug", "release") if args.variant == "both" else (args.variant,)
    results = []
    for variant in variants:
        if args.suite in ("lazy", "all"):
            results.append(build_variant(args, output, variant, transformer))
        if args.suite in ("mixed", "all"):
            results.append(build_mixed_variant(args, output, variant, transformer))
    retention_audit = retained_emcc.audit_toolchain(toolchain["bundleRoot"])
    (output / "toolchain-audit.json").write_text(json.dumps(retention_audit, indent=2) + "\n")
    assert retention_audit.get("passed") is True, "compiler retention audit did not pass"
    assert {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in sources} == source_hashes
    (output / "result.json").write_text(
        json.dumps({"passed": True, "results": results, "retentionAudit": retention_audit}, indent=2) + "\n"
    )
    print(f"PASS: {', '.join(variants)} real MAIN_MODULE / SIDE_MODULE pthread workflows; evidence {output}")


if __name__ == "__main__":
    main()
