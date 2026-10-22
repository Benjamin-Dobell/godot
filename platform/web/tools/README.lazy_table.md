# On-demand WebAssembly function tables

`lazy_table.py` transforms final **link products**, before template packaging or
GDExtension installation. It must never be run on an exported application's files.
The Web SCons `lazy_function_table` option is opt-in. Ordinary native builds are
unaffected.

```sh
python3 platform/web/tools/lazy_table.py main bin/godot.example.wasm
python3 platform/web/tools/lazy_table.py side bin/godot.side.example.wasm
# Intermediate engine-only correctness: keep extension entries eager, guard calls.
python3 platform/web/tools/lazy_table.py guarded-side extension.raw.wasm extension.guarded.wasm
# An optional third argument writes a separate output, preserving the input.
python3 platform/web/tools/lazy_table.py side input.wasm output.wasm
python3 platform/web/tools/tests/test_lazy_table.py
```

The roles are `main`, `side`, and `guarded-side`. The API is
`transform(data, role) -> (bytes, metadata)` and
`transform_file(path, role, output=None) -> metadata`. A complete bounded parse
precedes the write. Already transformed input is refused. SCons dependencies on
the option and tool must force a fresh raw link whenever either changes.

A side module's one active function-index element segment becomes passive. Its
original entries keep their positions. One final entry contains a small fill
thunk, published eagerly before the original start function. The main module
keeps its existing entries eager and appends one bitmap-setter thunk. Both modes
increase the dylink table allocation by one; main also increases its defined
table minimum. No exported function is added.

Starts call pure JavaScript imports, because Wasm instantiation runs before the
C stack/TLS setup on a pthread:

- `env.__breaka_lazy_register(base, count, fill_slot) -> bitmap_pointer` records
  the calling realm's range and returns zero before activation.
- `env.__breaka_lazy_fill(index)` fills the index in its owning module, marking
  the calling thread's bitmap after successful initialization.
- The eager thunk has signature `(index:i32, bitmap:i32) -> void`. Index `-1`
  installs the per-instance bitmap pointer; other indices initialize one slot
  in side mode. JavaScript calls the setter after TLS is ready.

Guards preserve every argument already on the operand stack, including for
`return_call_indirect`. Before activation they check `table.get` for null; after
activation they use the bitmap. The fixed 131,072-bit capacity is a shared ABI.
Runtime registration must reject a lazy range or bootstrap slot outside it.
Appended eager indices above capacity bypass bitmap reads and retain ordinary
indirect-call trap semantics. The dispatcher/bitmap lifetime must match the
Worker realm even when Emscripten reuses the pthread.

The `breaka.lazy-table` custom section contains UTF-8 JSON:

```json
{"version":1,"role":"side","bitmapBits":131072,"count":5,"exports":{"target":1},"aliases":[0,1,3,4],"guardedSites":2,"fillSlot":5}
```

`count` excludes the eager thunk. A side module's `fillSlot` is relative to its
dynamic table base; the main module's is absolute and its `count` is zero. Export
positions use the last occurrence of a function index, preserving Emscripten's
original `updateTableMap` behavior when identical-code folding creates duplicate
entries. `aliases` contains flat sparse pairs `[earlierPosition,lastPosition,...]`
for every duplicate, including non-exported functions, sorted by earlier position;
the main module emits an empty list because its eager map walk already observes
all entries. JavaScript uses these pairs to retain the canonical address when a
raw Wasm function is first observed through an earlier duplicate slot. All existing function indices are relocated when the JS imports are
added, including direct calls, function references, exports, starts, elements,
global expressions and name maps.

Unsupported table operations, a second table/memory, different element shapes,
unknown instruction encodings, relocatable objects, and instruction-offset debug
formats fail the build. The supported production shape is Emscripten 4.0.19.
The fixture suite retains all generated evidence in a fresh temporary directory;
it does not delete inputs or outputs. Real loader, pthread, pointer-identity and
game workflow tests are required in addition to the fixture suite.

For the intermediate engine-only comparison, `guarded-side` preserves the
extension's original active segment and exact dylink memory/table allocation.
It imports only `env.__breaka_lazy_fill` and inserts a `table.get`/null guard
before every ordinary or tail indirect call. It adds no registration, thunk,
bitmap global, function, export or start wrapper. Existing function references,
including an original start, relocate when the import is added.

This mode emits `breaka.guarded-table`, with this separate schema:

```json
{"version":1,"role":"side","count":5,"guardedSites":2}
```

`count` remains the original active element count. Either marker prevents any
second transform. The runtime treats guarded modules as eager and retains their
ordinary address-map behavior; their guards can fill a cold engine target through
the existing dispatcher. An unchanged eager extension lacks those guards and can
trap when it receives a cold engine function pointer. The explicit phase-two
export mode must require this guarded marker on every extension. Normal exports
continue to require a complete matching eager or lazy set.
