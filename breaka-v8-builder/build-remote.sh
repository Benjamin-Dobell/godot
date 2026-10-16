#!/usr/bin/env bash
set -Eeuo pipefail

BUILDER_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/template-version.sh
source "${BUILDER_DIR}/lib/template-version.sh"

kube_context="${BREAKA_BUILD_KUBE_CONTEXT:-breaka-ubuntu1}"
namespace="breaka-builds"
build_kind="template"
scons_jobs=4
cpu_limit=4
memory_gib=8
storage_gib=40
deadline_seconds=28800
template_version=""
output_dir=""
build_source_dir=""
keep_pod=false
print_manifest=false

usage() {
  cat <<'USAGE'
Usage: breaka-v8-builder/build-remote.sh --source <dir> --out <dir> [options]

Builds the Linux V8 Godot export templates (or an editor) natively on a Linux
Kubernetes node instead of in Docker on this machine, where amd64 has to be
emulated. It runs the same three steps as the Dockerfile (container/*.sh) in an
unprivileged, resource-capped pod in its own namespace, streams the source in,
follows the build, copies the artifacts out and deletes the pod.

The node also hosts production game servers, so the pod is capped (CPU, memory,
disk, an active deadline, and a ResourceQuota on the namespace) and requests
little, which makes it the first thing the kernel reclaims under pressure.

Options:
  --source <dir>            Clean Godot source checkout with GodotJS at modules/GodotJS
                            (git archive of both; see README.md). Required.
  --out <dir>               Empty local artifact directory. Required.
  --kind <template|editor|native-release|native-debug>
                            What to build (default: template). native-release is the dedicated
                            server's executable: template_release with its symbol table kept and its
                            DWARF in a separate .debugsymbols file (out: native-symbols/).
  --context <name>          kubectl context (default: $BREAKA_BUILD_KUBE_CONTEXT or breaka-ubuntu1).
  --namespace <name>        Namespace for the build pod (default: breaka-builds).
  --jobs <n>                SCons jobs (default: 4).
  --cpu <n>                 CPU limit for the pod, in cores (default: 4).
  --memory <GiB>            Memory limit for the pod, in GiB (default: 8).
  --template-version <v>    Output template version directory (default: from the source's version.py).
  --keep-pod                Do not delete the pod when finished (for debugging).
  --print-manifest          Print the build pod's manifest for --namespace and exit; nothing is created.
                            (Server-side dry-run it against the cluster's admission policies with
                            `kubectl apply --dry-run=server -f -` in an existing namespace.)
  -h, --help                Show this help.

Example:
  ./breaka-v8-builder/build-remote.sh \
    --source ~/Development/godot-clean-4.7.2-20260930 \
    --out breaka-v8-builder/.4-7-2-udev-no-output-20260930
USAGE
}

fail() {
  echo "[build-remote] $*" >&2
  exit 1
}

kube() {
  kubectl --context "${kube_context}" "$@"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source) [ "$#" -ge 2 ] || fail "--source requires a value"; build_source_dir="$2"; shift 2 ;;
    --out) [ "$#" -ge 2 ] || fail "--out requires a value"; output_dir="$2"; shift 2 ;;
    --kind) [ "$#" -ge 2 ] || fail "--kind requires a value"; build_kind="$2"; shift 2 ;;
    --context) [ "$#" -ge 2 ] || fail "--context requires a value"; kube_context="$2"; shift 2 ;;
    --namespace) [ "$#" -ge 2 ] || fail "--namespace requires a value"; namespace="$2"; shift 2 ;;
    --jobs) [ "$#" -ge 2 ] || fail "--jobs requires a value"; scons_jobs="$2"; shift 2 ;;
    --cpu) [ "$#" -ge 2 ] || fail "--cpu requires a value"; cpu_limit="$2"; shift 2 ;;
    --memory) [ "$#" -ge 2 ] || fail "--memory requires a value"; memory_gib="$2"; shift 2 ;;
    --template-version) [ "$#" -ge 2 ] || fail "--template-version requires a value"; template_version="$2"; shift 2 ;;
    --keep-pod) keep_pod=true; shift ;;
    --print-manifest) print_manifest=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

[ -n "${build_source_dir}" ] || fail "--source is required"
[ -n "${output_dir}" ] || [ "${print_manifest}" = true ] || fail "--out is required"
case "${build_kind}" in template|editor|native-release|native-debug) ;; *) fail "--kind must be template, editor, native-release or native-debug" ;; esac
for number in "${scons_jobs}" "${cpu_limit}" "${memory_gib}"; do
  case "${number}" in ''|*[!0-9]*) fail "--jobs, --cpu and --memory must be whole numbers" ;; esac
done

build_source_dir="$(CDPATH= cd -- "${build_source_dir}" && pwd)"
for required in SConstruct modules/GodotJS/package.json breaka-v8-builder/container/build-godot.sh \
  breaka-v8-builder/container/install-toolchain.sh breaka-v8-builder/container/bundle-godotjs-runtime.sh \
  breaka-v8-builder/container/pod-entrypoint.sh; do
  [ -f "${build_source_dir}/${required}" ] || fail "--source is missing ${required}: ${build_source_dir}"
done

if [ -z "${template_version}" ]; then
  template_version="$(default_template_version)"
fi

pod="godot-templates-$(date +%Y%m%d-%H%M%S)"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

pod_manifest() {
  cat <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: ${pod}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: breaka-v8-builder
    app.kubernetes.io/managed-by: build-remote.sh
spec:
  restartPolicy: Never
  activeDeadlineSeconds: ${deadline_seconds}
  terminationGracePeriodSeconds: 5
  automountServiceAccountToken: false
  nodeSelector:
    kubernetes.io/arch: amd64
  initContainers:
  - name: node-runtime
    image: node:24-bookworm-slim
    command: ["sh", "-c", "cp -a /usr/local/bin/node /node-share/node && cp -a /usr/local/lib/node_modules /node-share/node_modules"]
    resources:
      requests: {cpu: 50m, memory: 64Mi}
      limits: {cpu: 500m, memory: 256Mi}
    volumeMounts:
    - {name: node-share, mountPath: /node-share}
  containers:
  - name: builder
    image: ubuntu:22.04
    command: ["bash", "-c", "while [ ! -f /work/source-ready ]; do sleep 2; done; exec /src/breaka-v8-builder/container/pod-entrypoint.sh"]
    env:
    - {name: TARGETARCH, value: amd64}
    - {name: GODOT_BUILD, value: "${build_kind}"}
    - {name: GODOT_TEMPLATE_VERSION, value: "${template_version}"}
    - {name: SCONS_JOBS, value: "${scons_jobs}"}
    resources:
      requests: {cpu: 500m, memory: 2Gi, ephemeral-storage: 10Gi}
      limits: {cpu: "${cpu_limit}", memory: ${memory_gib}Gi, ephemeral-storage: ${storage_gib}Gi}
    volumeMounts:
    - {name: src, mountPath: /src}
    - {name: work, mountPath: /work}
    - {name: out, mountPath: /out}
    - {name: node-share, mountPath: /node-share}
  volumes:
  - {name: src, emptyDir: {}}
  - {name: work, emptyDir: {}}
  - {name: out, emptyDir: {}}
  - {name: node-share, emptyDir: {}}
EOF
}

if [ "${print_manifest}" = true ]; then
  pod_manifest
  exit 0
fi

if [ -e "${output_dir}" ]; then
  [ -d "${output_dir}" ] || fail "--out exists but is not a directory: ${output_dir}"
  [ -z "$(find "${output_dir}" -mindepth 1 -maxdepth 1 -print -quit)" ] \
    || fail "--out must be empty; refusing to replace existing artifacts: ${output_dir}"
else
  mkdir -p "${output_dir}"
fi
output_dir="$(CDPATH= cd -- "${output_dir}" && pwd)"
log_file="${output_dir}.build.log"

command -v kubectl >/dev/null 2>&1 || fail "kubectl is required"
kube get nodes >/dev/null 2>&1 || fail "Cannot reach the cluster with kubectl context ${kube_context}"
node_arches="$(kube get nodes -o jsonpath='{range .items[*]}{.status.nodeInfo.architecture}{"\n"}{end}' | sort -u | tr '\n' ' ')"
case " ${node_arches}" in
  *" amd64 "*) ;;
  *) fail "Context ${kube_context} has no amd64 node (found: ${node_arches}); this builds linux/amd64 natively" ;;
esac

log_pid=""
cleanup() {
  local status=$?
  [ -z "${log_pid}" ] || kill "${log_pid}" 2>/dev/null || true
  if [ "${keep_pod}" = true ]; then
    echo "[build-remote] Leaving pod ${namespace}/${pod} in place (--keep-pod); delete it with:" >&2
    echo "  kubectl --context ${kube_context} -n ${namespace} delete pod ${pod}" >&2
  else
    kube -n "${namespace}" delete pod "${pod}" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  fi
  exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "[build-remote] context=${kube_context} namespace=${namespace} pod=${pod}"
echo "[build-remote] ${build_kind} ${template_version}: ${scons_jobs} jobs, limits ${cpu_limit} CPU / ${memory_gib}Gi / ${storage_gib}Gi disk"

kube apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: ${namespace}
  labels:
    app.kubernetes.io/managed-by: breaka-v8-builder
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: build-limits
  namespace: ${namespace}
spec:
  hard:
    pods: "2"
    limits.cpu: "$((cpu_limit + 1))"
    limits.memory: "$((memory_gib + 1))Gi"
EOF

busy="$(kube -n "${namespace}" get pods -l app.kubernetes.io/name=breaka-v8-builder --no-headers 2>/dev/null | awk '{print $1}' | tr '\n' ' ')"
[ -z "${busy}" ] || fail "Another build is running in ${namespace}: ${busy}(delete it first)"

pod_manifest | kube create -f - >/dev/null

echo "[build-remote] waiting for the pod to start (image pulls)"
if ! kube -n "${namespace}" wait --for=condition=Ready "pod/${pod}" --timeout=20m >/dev/null; then
  kube -n "${namespace}" describe "pod/${pod}" | tail -25 >&2 || true
  fail "The build pod did not become ready"
fi

remote() {
  kube -n "${namespace}" exec "${pod}" -c builder -- "$@"
}

echo "[build-remote] streaming ${build_source_dir} into the pod"
local_files="$(find "${build_source_dir}" -type f | wc -l | tr -d ' ')"
# --no-xattrs: macOS tar otherwise writes a LIBARCHIVE.xattr header per file (com.apple.provenance),
# which GNU tar in the pod warns about once per file.
COPYFILE_DISABLE=1 tar --no-xattrs -C "${build_source_dir}" -czf - . \
  | kube -n "${namespace}" exec -i "${pod}" -c builder -- tar -xzf - -C /src
remote_files="$(remote sh -c 'find /src -type f | wc -l' | tr -d ' \r')"
[ "${local_files}" = "${remote_files}" ] \
  || fail "Source transfer is incomplete: ${local_files} files locally, ${remote_files} in the pod"
remote touch /work/source-ready

echo "[build-remote] building; log: ${log_file}"
kube -n "${namespace}" logs -f "${pod}" -c builder >"${log_file}" 2>&1 &
log_pid=$!

failures=0
minutes=0
while true; do
  if remote test -f /work/build-done 2>/dev/null; then
    break
  fi
  if remote test -f /work/build-failed 2>/dev/null; then
    tail -40 "${log_file}" >&2 || true
    fail "The build failed inside the pod (full log: ${log_file})"
  fi
  phase="$(kube -n "${namespace}" get pod "${pod}" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  case "${phase}" in
    Running|Pending) failures=0 ;;
    Failed|Succeeded|Unknown|"")
      failures=$((failures + 1))
      if [ "${failures}" -ge 10 ]; then
        kube -n "${namespace}" describe "pod/${pod}" | tail -25 >&2 || true
        fail "The build pod is ${phase:-unreachable} (evicted, out of memory or past its deadline?); log: ${log_file}"
      fi
      ;;
  esac
  sleep 30
  minutes=$((minutes + 1))
  if [ $((minutes % 10)) -eq 0 ]; then
    echo "[build-remote] $((minutes / 2)) minutes elapsed, last log line: $(tail -1 "${log_file}" | cut -c1-120)"
  fi
done

echo "[build-remote] build finished; copying artifacts to ${output_dir}"
remote tar -C /out -cf - . | tar -xf - -C "${output_dir}"

if [ "${build_kind}" = "template" ]; then
  for template in linux_release.x86_64 linux_debug.x86_64; do
    [ -s "${output_dir}/templates/${template_version}/${template}" ] \
      || fail "Missing artifact: ${output_dir}/templates/${template_version}/${template}"
  done
elif [ "${build_kind}" = "native-release" ] || [ "${build_kind}" = "native-debug" ]; then
  native_name="linux_release.x86_64"
  [ "${build_kind}" = "native-debug" ] && native_name="linux_debug.x86_64"
  for artifact in "${native_name}" "${native_name}.debugsymbols"; do
    [ -s "${output_dir}/native-symbols/${artifact}" ] \
      || fail "Missing artifact: ${output_dir}/native-symbols/${artifact}"
  done
fi
grep -qx '#define JSB_WITH_V8 1' "${output_dir}/BUILD-INFO" || fail "BUILD-INFO does not record a V8 build"

node_name="$(kube -n "${namespace}" get pod "${pod}" -o jsonpath='{.spec.nodeName}' 2>/dev/null || true)"
{
  echo "built_on_kube_context=${kube_context}"
  echo "built_on_node=${node_name}"
  echo "pod=${namespace}/${pod}"
  echo "scons_jobs=${scons_jobs} cpu_limit=${cpu_limit} memory_limit=${memory_gib}Gi"
  echo "started_at=${started_at}"
  echo "finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  [ ! -f "${build_source_dir}/SOURCE-REVISIONS.txt" ] || sed 's/^/source: /' "${build_source_dir}/SOURCE-REVISIONS.txt"
  (cd "${output_dir}" && find . -type f -not -name REMOTE-BUILD-INFO -exec shasum -a 256 {} \; | sort -k2 | sed 's/^/sha256: /')
} > "${output_dir}/REMOTE-BUILD-INFO"

cat "${output_dir}/REMOTE-BUILD-INFO"
echo "[build-remote] Build artifacts are available in ${output_dir}"
