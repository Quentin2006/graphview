FROM debian:stable-slim@sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates build-essential python3 python3-pip python3-venv \
      ripgrep jq iproute2 procps \
    && rm -rf /var/lib/apt/lists/*
# Debian marks its Python as externally managed (PEP 668), so pip refuses to install
# anything. A lane container is disposable, so drop the marker and let pip work;
# python3-venv stays installed for code that wants an isolated environment.
RUN rm -f /usr/lib/python3*/EXTERNALLY-MANAGED
# Node LTS (22.x) + npm from nodejs.org; no host environment is baked in.
ARG NODE_VERSION=22.20.0
ARG TARGETARCH
# TARGETARCH is set by BuildKit/Podman for cross-builds but may be empty on a plain
# `podman build`; fall back to dpkg (debian arch names match: amd64, arm64).
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "Unsupported architecture '${arch}' for Node.js tarball (supported: amd64, arm64)" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo "/tmp/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
    && curl -fsSLo /tmp/SHASUMS256.txt "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" \
    && grep " node-v${NODE_VERSION}-linux-${node_arch}.tar.xz$" /tmp/SHASUMS256.txt > /tmp/node.sha256 \
    && (cd /tmp && sha256sum -c node.sha256) \
    && tar -xJf "/tmp/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" -C /usr/local --strip-components=1 \
    && rm -f "/tmp/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" /tmp/SHASUMS256.txt /tmp/node.sha256
