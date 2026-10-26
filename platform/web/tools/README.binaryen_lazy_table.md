# Registered Binaryen function-table build integration

`lazy_function_table` remains opt-in. Ordinary eager and native builds need no new
options. The engine main module, engine side module, and three GDExtensions are
linked normally by Emscripten; no SCons post-action rewrites their Wasm files.
The historical `lazy_table.py` tool and its version-1 fixtures are retained as
reference evidence, not used by these build hooks.

## Selected toolchain

Select the reviewed Emscripten 6.0.12 fork by putting its real compiler directory
first on `PATH`. Set these SCons arguments explicitly:

- `binaryen_root`: an absolute or user-relative SDK directory containing
  `bin/wasm-opt` (`wasm-opt.exe` on Windows).
- `binaryen_manifest_sha256`: the exact lowercase SHA-256 of the package
  manifest `breaka-toolchain.json` inside that root.
- For extensions, `lazy_table_build_helpers`: the corresponding Godot source
  file `platform/web/emscripten_helpers.py`.

The SDK driver patch is `emscripten-6.0.12-lazy-table.patch` in this directory.
Apply it to the official 6.0.12 SDK before configuring the build; the helper
checks the resulting exact source hashes. The SDK version file is a JSON string.
Closure is resolved from that selected SDK instead of a separate Homebrew SDK.

The runtime loader follows 6.0.12's module-local weak-import proxy and relocated
`WebAssembly.Global` exports. Its two additions prepare lazy metadata before
instantiation and register canonical addresses before the table/GOT scan.
The table-map, callback allocation, dynCall and TLS callback contracts were
compared with 4.0.19; the TLS and dynCall wrappers still call upstream functions.
Updating these pins does not qualify an export: the acceptance gates below
still apply.

The package manifest uses this versioned shape; each key is a canonical relative
POSIX file path and each value is its lowercase SHA-256:

```json
{"version":1,"files":{"bin/wasm-opt":"<sha256>","lib/libbinaryen.dylib":"<sha256>"}}
```

The qualified package manifest must enumerate the complete compiler closure. The
current package lists all eight Binaryen tools and `lib/libbinaryen.dylib`; the
short example above only illustrates the schema. Pinning `wasm-opt` alone is
insufficient: its shared library contains the pass and can change while the
launcher executable stays byte-identical. Every listed file and the manifest are
link dependencies. Duplicate JSON keys, unsupported schemas, invalid paths,
symlink escapes, missing files and hash mismatches fail configuration.

The shared helper verifies Binaryen version 133, the registered
`--breaka-lazy-table` pass, all manifest file hashes, the Emscripten version, four
runtime-library source hashes and signatures, and both final driver source
hashes. The driver must contain `BREAKA_LAZY_TABLE_TOOLCHAIN_ABI = 1` and the
`LAZY_FUNCTION_TABLE` setting. Capability ABI 1 identifies the SDK hook, not the
compiled metadata schema: the new compiled pass emits version-2 metadata for its
compiled ensure-helper ABI. The runtime and all five compiled modules must agree
on that metadata version.

The chosen directory is explicitly copied into the build environment as
`EM_BINARYEN_ROOT`. This does not depend on SCons `import_env_vars` and does not
modify the invoking process environment. Source and complete compiler-package inputs are link
dependencies, as is the eager/lazy mode, so a mode or tool change cannot reuse the
opposite mode's linked binary. The expensive C++ object cache can remain shared.

## Link roles and ordering

For the engine, use `lazy_function_table=yes`, `dlink_enabled=yes` and
`arch=wasm32`, plus the two Binaryen arguments. The main link receives
`-sLAZY_FUNCTION_TABLE=main`; the engine side link receives
`-sLAZY_FUNCTION_TABLE=side`. The main module retains
`__breaka_lazy_allocate_bitmap`, `__breaka_lazy_bitmap_bits`, and
`__breaka_lazy_ensure` (Emscripten's export-list spelling has one additional
leading underscore), and the existing pure-JS register/fill imports.

Each of AprilTag, SQLite and Scene Synchronizer accepts the same two Binaryen
arguments and `lazy_table_build_helpers`. Its `lazy_function_table=yes` selects
`-sLAZY_FUNCTION_TABLE=side`. The separate diagnostic
`guarded_function_table=yes` selects `guarded-side`; the two options are mutually
exclusive. A matching eager control can select the same pinned tools with both
mode options omitted. It receives no `LAZY_FUNCTION_TABLE` setting. The old
`lazy_table_transformer` argument is rejected with a migration error.

The reviewed Emscripten driver runs the registered pass at the end of
`phase_binaryen`, after normal optimization, metaDCE, import/export minification
and Closure, before symbol-map emission and stripping. It passes
`--pass-arg=breaka-lazy-table-role@ROLE` and then runs only the function-local
`simplify-locals`, `optimize-instructions` and `vacuum` passes. No later pass may
merge function identities or reorder table entries without recomputing alias
metadata. This ordering preserves pointer identity and worker-start metadata.
The driver validates the main/side role and rejects memory64, WASM2JS and split
modules.

## Checks and acceptance

`platform/web/tests/test_binaryen_build_hooks.py` exercises configuration with
retained synthetic inputs and mocked capability queries. It does not invoke a
compiler, rewrite Wasm, or delete fixtures. Its negative cases cover incorrect
source/package pins, changed shared libraries with unchanged launchers, manifest
schema and path safety, capabilities, roles, platform and environment ownership.

Those checks establish build configuration only. Before accepting new templates,
run the registered pass's typed-IR tests, real five-module links, optimizer
validation, worker-start/pointer-identity fixtures and genuine game workflows.
Audit actual exported bootstrap, main/side Wasm and all three extension payloads;
never infer qualification from this helper's success alone. Preserve both eager
and lazy artifacts and all diagnostic failures.
