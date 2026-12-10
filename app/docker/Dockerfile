FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates build-essential python3 python3-pip python3-venv \
      ripgrep jq iproute2 procps \
    && rm -rf /var/lib/apt/lists/*
# Node LTS (22.x) + npm from nodejs.org; no host environment is baked in.
ARG NODE_VERSION=22.20.0
ARG TARGETARCH=
# TARGETARCH is set by BuildKit/Podman for cross-builds but may be empty on a plain
# `podman build`; fall back to dpkg (debian arch names match: amd64, arm64).
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "Unsupported architecture '${arch}' for Node.js tarball (supported: amd64, arm64)" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm -f /tmp/node.tar.xz
