#!/usr/bin/env bash
# Installs the Linux build toolchain and links the Node runtime that the image
# (Dockerfile) or the pod (build-remote.sh) provides at /usr/local/bin/node and
# /usr/local/lib/node_modules. The compiler stays on Ubuntu 22.04 to match the
# GodotJS Linux workflow. Shared by the Docker and the Kubernetes build paths so
# they cannot drift.
set -Eeuo pipefail

export DEBIAN_FRONTEND=noninteractive

ln -sf /usr/local/bin/node /usr/local/bin/nodejs
ln -sf /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack

apt-get update
apt-get install -y --no-install-recommends \
  build-essential \
  ca-certificates \
  curl \
  file \
  git \
  libasound2-dev \
  libdbus-1-dev \
  libdecor-0-dev \
  libfontconfig1-dev \
  libfreetype6-dev \
  libgl1-mesa-dev \
  libglu1-mesa-dev \
  libpulse-dev \
  libudev-dev \
  libvulkan-dev \
  libwayland-bin \
  libwayland-dev \
  libx11-dev \
  libxcursor-dev \
  libxi-dev \
  libxinerama-dev \
  libxkbcommon-dev \
  libxrandr-dev \
  pkg-config \
  python3 \
  python3-pip \
  unzip \
  zip
# Godot's godot-deps action installs zstandard for Python versions before 3.14.
python3 -m pip install --no-cache-dir scons==4.10.1 zstandard
