# syntax=docker/dockerfile:1.7

# The compiler stays on Ubuntu 22.04 to match the GodotJS Linux workflow.
FROM node:24-bookworm-slim AS node-runtime

FROM ubuntu:22.04 AS builder

ARG TARGETARCH
ARG GODOT_ARCH=""
ARG GODOT_BUILD=template
ARG GODOT_TEMPLATE_VERSION=4.7.dev
ARG SCONS_JOBS=0

ENV DEBIAN_FRONTEND=noninteractive
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules

# The steps below live in breaka-v8-builder/container/*.sh, shared with
# build-remote.sh (which runs them in a Kubernetes pod), so both build paths
# stay identical.
COPY breaka-v8-builder/container/install-toolchain.sh /usr/local/bin/breaka-install-toolchain
RUN /usr/local/bin/breaka-install-toolchain

WORKDIR /src

COPY . /src

WORKDIR /src/modules/GodotJS
RUN /src/breaka-v8-builder/container/bundle-godotjs-runtime.sh

WORKDIR /src
RUN /src/breaka-v8-builder/container/build-godot.sh

FROM scratch AS artifact

COPY --from=builder /out/ /
