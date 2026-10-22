# Web platform port

This folder contains the C++ and JavaScript code for the Web platform port,
compiled using [Emscripten](https://emscripten.org/).

It also contains a ESLint linting setup (see [`package.json`](package.json)).

See also [`misc/dist/html`](/misc/dist/html) folder for additional files used by
this platform such as the html shell (web page).

## Documentation

- [Compiling for the Web](https://docs.godotengine.org/en/latest/engine_details/development/compiling/compiling_for_web.html)
  - Instructions on building this platform port from source.
- [Exporting for the Web](https://docs.godotengine.org/en/latest/tutorials/export/exporting_for_web.html)
  - Instructions on using the compiled export templates to export a project.

## On-demand function tables (experimental)

`lazy_function_table=yes` is an opt-in Web template option. It requires
`dlink_enabled=yes`, `arch=wasm32`, and the audited Emscripten 4.0.19 toolchain.
The build checks the hashes and signatures of the Emscripten libraries it
overrides. Native builds and the default Web configuration are unaffected.

The link post-actions transform the main and engine side modules before template
packaging. A side module's function element segment becomes passive; indirect
calls populate its original slots as needed. Export-address metadata preserves
the same function pointers through C++, GOT resolution, and `dlsym`. The parser
rejects table operations and module shapes that it cannot safely transform.
Changing the option or transformer forces fresh links, so previously transformed
output is never transformed a second time.

Lazy state follows each Worker/Wasm instance. Emscripten runs module starts before
pthread stack/TLS initialization, and a pooled Worker retains its Wasm instances
when a later pthread resets TLS. Registration and initial fills therefore use an
allocation-free JavaScript path. After stack and TLS initialization, a small C++
helper allocates the instance's bitmap; subsequent calls use a bounded bitmap
guard. Each lazy module reserves one eager fill-thunk slot. The bitmap and registry
survive pthread reuse with the table they describe.

Every dynamically linked GDExtension must be transformed during its own build:

```sh
python3 platform/web/tools/lazy_table.py side /path/to/linked-extension.wasm
```

This command operates on a link product before installation/export. Do not
transform deployed or exported application files. Validate that the main module,
engine side module and all extensions carry compatible `breaka.lazy-table`
metadata before using a lazy template for a game export.

Focused checks (all fixtures and outputs are retained):

```sh
node platform/web/tests/test_lazy_table_library.mjs
python3 -B platform/web/tests/test_lazy_table_integration.py \
  --sdk-root /absolute/path/to/emscripten-4.0.19 \
  --output-parent /absolute/path/to/existing-evidence-directory \
  --closure
```

The integration test requires an existing Emscripten **4.0.19 SDK directory**
(containing `emscripten-version.txt`, `emcc.py` and `em++.py`) and an existing
absolute evidence parent on a POSIX host. It creates a fresh output directory and
uses the repository's `tests/retained_emcc.py` to generate four recursive compiler
launchers. No installed SDK files are patched. The helper retains Python SDK
cleanup requests in its owned scratch directory and refuses unexpected removal
requests; native compiler and Java executable internals are outside this guard's
scope. Compiler receipts, source hashes, generated modules and failed attempts
remain in the evidence directory.

By default, both debug and release fixture links run the lifecycle and mixed-mode
suites. These cover real main/side-module loading, pthread reuse, pointer identity,
late loading, and the cold-callback failure of an unguarded eager extension next
to a lazy engine. The corresponding eager, guarded-eager and all-lazy controls
must succeed. `--closure` also qualifies Closure links; `--suite lazy|mixed` and
`--variant debug|release` select a focused diagnostic run.

Production acceptance also requires real game debug/release browser coverage,
worker-heavy transitions and device memory/performance measurements. Small
fixtures alone do not establish those results.

## Artwork license

[`logo.svg`](export/logo.svg) and [`run_icon.svg`](export/run_icon.svg) are licensed under
[Creative Commons Attribution 3.0 Unported](https://www.w3.org/html/logo/faq.html#how-licenced)
per the HTML5 logo usage guidelines.
