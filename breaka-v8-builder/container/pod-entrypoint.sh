#!/usr/bin/env bash
# Runs inside the build pod (see build-remote.sh) once the source has been
# streamed to /src. It performs the same three steps as the Dockerfile, using
# the same scripts, and leaves the artifacts in /out.
#
# The outcome is reported through marker files in /work because a finished
# container's filesystem cannot be copied out: after the build the pod stays
# alive (sleeping) so the client can read /out, and the client deletes it.
set -Eeuo pipefail

# The node-runtime init container provides Node (the Dockerfile copies it from
# the node image in the same way).
cp -a /node-share/node /usr/local/bin/node
cp -a /node-share/node_modules /usr/local/lib/node_modules

export DEBIAN_FRONTEND=noninteractive
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

cd /src
if ./breaka-v8-builder/container/install-toolchain.sh \
  && (cd modules/GodotJS && /src/breaka-v8-builder/container/bundle-godotjs-runtime.sh) \
  && ./breaka-v8-builder/container/build-godot.sh; then
  touch /work/build-done
else
  status=$?
  echo "[pod] build failed with status ${status}" >&2
  touch /work/build-failed
fi

# The pod's active deadline bounds how long this can last.
exec sleep infinity
