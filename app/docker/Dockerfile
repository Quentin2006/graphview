FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates build-essential python3 python3-pip python3-venv \
      ripgrep jq iproute2 procps \
    && rm -rf /var/lib/apt/lists/*
# Node LTS (22.x) + npm from nodejs.org; no host environment is baked in.
ARG NODE_VERSION=22.20.0
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm -f /tmp/node.tar.xz
