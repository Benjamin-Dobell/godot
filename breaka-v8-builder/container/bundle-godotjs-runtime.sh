#!/usr/bin/env bash
# Match modules/GodotJS/.github/workflows/misc_environment.yml: build the GodotJS
# runtime bundle from the module checkout, then consume scripts/out in the Godot
# SCons build. The workflow's pnpm action resolves the pinned packageManager
# declaration in modules/GodotJS/package.json. Run from modules/GodotJS.
set -Eeuo pipefail

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

corepack enable
pnpm install
pnpm build
test -s scripts/out/jsb.runtime.bundle.js
test -s scripts/out/jsb.editor.bundle.js
