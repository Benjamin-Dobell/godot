#!/usr/bin/env bash
# Builds the Godot export templates (or an editor) and writes the artifacts and
# BUILD-INFO to /out. Run from the Godot source root, after
# bundle-godotjs-runtime.sh. Shared by the Docker and the Kubernetes build paths.
#
# Environment: TARGETARCH (amd64|arm64), GODOT_BUILD (template|editor|native-debug|
# native-release), GODOT_TEMPLATE_VERSION, and optionally GODOT_ARCH and SCONS_JOBS
# (0 lets SCons choose).
set -eu

: "${TARGETARCH:?TARGETARCH is required}"
: "${GODOT_BUILD:?GODOT_BUILD is required}"
: "${GODOT_TEMPLATE_VERSION:?GODOT_TEMPLATE_VERSION is required}"
GODOT_ARCH="${GODOT_ARCH:-}"
SCONS_JOBS="${SCONS_JOBS:-0}"

case "${TARGETARCH}" in
  amd64)
    expected_arch=x86_64
    ;;
  arm64)
    expected_arch=arm64
    ;;
  *)
    echo "Unsupported Docker target architecture: ${TARGETARCH}" >&2
    exit 1
    ;;
esac

godot_arch="${GODOT_ARCH:-${expected_arch}}"
if [ "${godot_arch}" != "${expected_arch}" ]; then
  echo "GODOT_ARCH=${godot_arch} does not match --platform architecture ${TARGETARCH}; cross-compilation is intentionally not configured" >&2
  exit 1
fi

case "${GODOT_BUILD}" in
  template|editor|native-debug|native-release)
    ;;
  *)
    echo "GODOT_BUILD must be template, editor, native-debug, or native-release; received: ${GODOT_BUILD}" >&2
    exit 1
    ;;
esac

# Keep the GodotJS Linux workflow's SCons contract. OpenXR and udev are the
# two user-authorized server-template deviations: this dedicated Linux export
# has no XR/VR surface or gamepad hotplug callback requirement. `udev=no`
# excludes SDL's compiled libudev path; it is not a runtime environment hint.
scons_flags="platform=linuxbsd arch=${godot_arch} verbose=yes warnings=extra strict_checks=yes module_text_server_fb_enabled=yes skip_js_runtime=yes module_openxr_enabled=no udev=no cache_path=/tmp/breaka-scons-cache redirect_build_objects=no"
if [ "${GODOT_BUILD}" = "template" ]; then
  scons_flags="${scons_flags} debug_symbols=no"
elif [ "${GODOT_BUILD}" = "native-debug" ] || [ "${GODOT_BUILD}" = "native-release" ]; then
  scons_flags="${scons_flags} debug_symbols=yes separate_debug_symbols=yes"
fi

export BUILD_NAME=gh

run_scons() {
  target="$1"
  log="/tmp/breaka-scons-${target}.log"

  echo "Building SCons target ${target}..."
  set +e
  if [ "${SCONS_JOBS}" = "0" ]; then
    scons "target=${target}" ${scons_flags} >"${log}" 2>&1
  else
    scons -j"${SCONS_JOBS}" "target=${target}" ${scons_flags} >"${log}" 2>&1
  fi
  status=$?
  set -e

  if [ "${status}" -ne 0 ]; then
    echo "SCons target ${target} failed; concise diagnostic follows." >&2
    if ! grep -E -i 'fatal error:|error:|killed|cc1plus|collect2|undefined reference|out of memory' "${log}"; then
      tail -n 200 "${log}"
    fi
    exit "${status}"
  fi
}

if [ "${GODOT_BUILD}" = "template" ]; then
  # Match the delegated godot-build action: export templates omit editor code.
  rm -rf editor
  run_scons template_release
  run_scons template_debug

  strip "bin/godot.linuxbsd.template_release.${godot_arch}"
  strip "bin/godot.linuxbsd.template_debug.${godot_arch}"

  install -D -m 0755 "bin/godot.linuxbsd.template_release.${godot_arch}" \
    "/out/templates/${GODOT_TEMPLATE_VERSION}/linux_release.${godot_arch}"
  install -D -m 0755 "bin/godot.linuxbsd.template_debug.${godot_arch}" \
    "/out/templates/${GODOT_TEMPLATE_VERSION}/linux_debug.${godot_arch}"
elif [ "${GODOT_BUILD}" = "native-debug" ] || [ "${GODOT_BUILD}" = "native-release" ]; then
  # Native root-cause diagnostic: one selected template target with matching
  # DWARF, without the normal artifact target's final strip.
  rm -rf editor
  if [ "${GODOT_BUILD}" = "native-debug" ]; then
    symbol_target=template_debug
    output_name=linux_debug
  else
    symbol_target=template_release
    output_name=linux_release
  fi
  run_scons "${symbol_target}"

  binary="bin/godot.linuxbsd.${symbol_target}.${godot_arch}"
  symbols="${binary}.debugsymbols"
  test -s "${binary}"
  test -s "${symbols}"
  readelf -S "${binary}" | grep -q '\.gnu_debuglink'
  readelf -S "${symbols}" | grep -q '\.debug_info'

  install -D -m 0755 "${binary}" "/out/native-symbols/${output_name}.${godot_arch}"
  install -D -m 0644 "${symbols}" "/out/native-symbols/${output_name}.${godot_arch}.debugsymbols"
else
  run_scons editor
  strip "bin/godot.linuxbsd.editor.${godot_arch}"
  install -D -m 0755 "bin/godot.linuxbsd.editor.${godot_arch}" \
    "/out/editor/godot.linuxbsd.editor.${godot_arch}"
fi

grep -qx '#define JSB_WITH_QUICKJS 0' modules/GodotJS/jsb.gen.h
grep -qx '#define JSB_PREFER_QUICKJS_NG 0' modules/GodotJS/jsb.gen.h
grep -qx '#define JSB_WITH_V8 1' modules/GodotJS/jsb.gen.h
grep -qx '#define JSB_WITH_JAVASCRIPTCORE 0' modules/GodotJS/jsb.gen.h

{
  echo "godot_build=${GODOT_BUILD}"
  echo "godot_arch=${godot_arch}"
  echo "docker_target_arch=${TARGETARCH}"
  echo "godot_template_version=${GODOT_TEMPLATE_VERSION}"
  grep '^#define JSB_' modules/GodotJS/jsb.gen.h
} > /out/BUILD-INFO

find /out -type f -exec file {} \;
