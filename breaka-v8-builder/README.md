# Breaka V8 Linux Godot Builder

This folder builds the local Godot 4.7.x + GodotJS source tree in Docker for
Breaka’s Linux V8 RPG export (Godot 4.7.2 base). It never selects GodotJSC, QuickJS, or QuickJS-NG.

The builder follows the GodotJS Linux workflow: Ubuntu 22.04, Node 24, SCons
4.10.1, a prebuilt GodotJS TypeScript runtime, and `platform=linuxbsd`.
Its runtime-bundle stage specifically mirrors
`modules/GodotJS/.github/workflows/misc_environment.yml`: from the GodotJS
checkout it runs `pnpm install`, then `pnpm build`, and requires the resulting
`scripts/out` runtime/editor bundles before SCons starts.

## Build AMD64 export templates

```sh
./breaka-v8-builder/build.sh \
  --kind template \
  --platform linux/amd64 \
  --install-template
```

The template build emits both release and debug templates, named for Godot’s
standard discovery contract:

```text
breaka-v8-builder/.output/templates/<template-resolver-version>/linux_release.x86_64
breaka-v8-builder/.output/templates/<template-resolver-version>/linux_debug.x86_64
```

`--install-template` copies them to the host’s standard Godot template
directory. On macOS that is:

```text
~/Library/Application Support/Godot/export_templates/<template-resolver-version>/
```

By default, `<template-resolver-version>` is derived from the selected source
checkout's `version.py` (for the current source, `4.7.2.stable`; the patch
number is part of the name only when it is non-zero, as in `4.7.dev`). This is
the directory name Godot's export resolver uses. It intentionally does not use the
editor's display-only custom-build suffix; pass `--template-version` only when
an export resolver explicitly requires a different directory.

The wrapper refuses to overwrite a non-empty artifact directory. Use a fresh
`--out` path for a new build.

## Build on a Linux Kubernetes node

Docker Desktop on Apple Silicon has to run the `linux/amd64` build under emulation, which is slow and
fragile. `build-remote.sh` runs the same build natively on an amd64 Kubernetes node instead (by default
the `breaka-ubuntu1` context):

```sh
./breaka-v8-builder/build-remote.sh \
  --source /path/to/clean-godot \
  --out /path/to/empty-output-dir
```

It creates (or reuses) the `breaka-builds` namespace with a ResourceQuota, starts one unprivileged pod
(`ubuntu:22.04`, Node copied from `node:24-bookworm-slim` by an init container, exactly as the
Dockerfile does), streams the source tree into it, runs `container/install-toolchain.sh`,
`container/bundle-godotjs-runtime.sh` and `container/build-godot.sh`, follows the log
(`<out>.build.log`), copies `/out` back, writes `REMOTE-BUILD-INFO` (node, limits, source revisions and
the SHA-256 of every artifact) and deletes the pod. The Dockerfile runs the same three scripts, so the
two paths cannot drift.

The node also hosts production game servers, so the pod is capped (default 4 CPUs, 8 GiB memory, 40 GiB
disk, 8 hour deadline, `--jobs 4`) and requests little (500m CPU, 2 GiB), which makes it the first
workload the kernel reclaims under pressure. Watch `kubectl --context breaka-ubuntu1 top nodes` during
a build. The script deletes the pod when it exits, including on Ctrl-C; the deadline bounds it if the
client dies. `--keep-pod` retains it for debugging.

Measured (2026-09-30, `template` kind, both `template_release` and `template_debug`, `--jobs 4 --cpu 4
--memory 8`): 70 minutes end to end, the pod peaking near 0.8 GiB of memory and 4 cores, the node at about
66% CPU while it ran and no production pod restarted.

## Clean, revision-pinned source context

For a reproducible build, point `--source` at a clean Godot checkout with its
clean GodotJS checkout at `modules/GodotJS`, rather than using a developer's
dirty working tree:

```sh
./breaka-v8-builder/build.sh \
  --source /path/to/clean-godot \
  --kind template \
  --platform linux/amd64 \
  --out /tmp/breaka-v8-templates \
  --install-template
```

The source context must contain the reviewed `.dockerignore` that preserves
`platform/android/api/**`; those platform-neutral Java API stubs are required
by the native build even when Android is not being built.

The SCons invocation follows the GodotJS Linux workflow's explicit targets,
cache, strict checks, and generated `scripts/out` artifact contract. Its
server-template deviations are `module_openxr_enabled=no` and `udev=no`:
the dedicated headless Linux V8 export has no XR/VR surface and does not need
SDL/libudev gamepad-connection callbacks. `udev=no` removes that compiled
libudev path rather than applying a runtime environment hint. Use this output
only through an isolated server export selection; preserve generic client
templates. The builder does not patch Godot, GodotJS, or OpenXR source to make
these selections.

## Build an editor

```sh
./breaka-v8-builder/build.sh \
  --kind editor \
  --platform linux/amd64 \
  --out /tmp/breaka-godot-v8-editor
```

## Architecture selection

`--platform` chooses Docker’s target architecture and the Dockerfile derives a
matching Godot architecture (`linux/amd64` -> `x86_64`, `linux/arm64` ->
`arm64`). `--arch` can state that choice explicitly. Deliberate cross-compiles
are rejected because the local Linux build configuration does not provide a
cross-toolchain; use a matching native/emulated Docker platform instead.

Each artifact directory contains `BUILD-INFO`, including the generated
GodotJS engine macros. A valid V8 build records `JSB_WITH_V8 1` and both
QuickJS/JSC selections as disabled.
