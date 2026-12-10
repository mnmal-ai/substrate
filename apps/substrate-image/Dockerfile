# syntax=docker/dockerfile:1.28
#
# The substrate server with the in-tree plugins, laid out as `substrate init`
# lays out a runtime: binary and plugins in one node_modules, SUBSTRATE_PLUGIN_DIR
# pointing at it. The root docker-compose.yml builds it next to Postgres; on
# its own, from the repository root:
#
#   docker build -t substrate -f apps/substrate-image/Dockerfile .
#
# Node comes from nodejs.org, checked against the release's published SHA-256,
# so the image does not wait for a Node base image to be published. NODE_VERSION
# tracks package.json#engines.node; change the two checksums with it, from
# https://nodejs.org/dist/v<version>/SHASUMS256.txt. The pnpm version tracks
# package.json#packageManager: the install runs --frozen-lockfile, so another
# pnpm major would resolve a lockfile it did not write.

FROM debian:trixie-slim AS node
ARG NODE_VERSION=26.15.0
ARG NODE_SHA256_X64=a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0
ARG NODE_SHA256_ARM64=7fee839b2ac4e5f1ed4cf56c2e484b317e9ca8e06b7829fa10ba465a98251e67
# curl also serves the HEALTHCHECK; the Node binary links libatomic.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl libatomic1; \
    rm -rf /var/lib/apt/lists/*; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; sha="$NODE_SHA256_X64" ;; \
      arm64) arch=arm64; sha="$NODE_SHA256_ARM64" ;; \
      *) echo "no Node checksum for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    tarball="node-v${NODE_VERSION}-linux-${arch}.tar.gz"; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${tarball}"; \
    echo "${sha}  ${tarball}" | sha256sum -c -; \
    tar -xzf "$tarball" -C /usr/local --strip-components=1 --no-same-owner; \
    rm "$tarball" /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md; \
    groupadd --gid 1000 node; \
    useradd --uid 1000 --gid node --shell /bin/bash --create-home node; \
    node --version

FROM node AS build
WORKDIR /repo
RUN npm install -g pnpm@12.28.0

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json tsconfig.bundle.json ./
COPY packages packages
COPY plugins plugins
COPY apps apps

RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm config set store-dir /pnpm-store && \
    pnpm install --frozen-lockfile --ignore-scripts && \
    pnpm turbo build --filter=@mnmal-ai/substrate-image... && \
    pnpm --filter @mnmal-ai/substrate-image deploy --prod --legacy /deploy

FROM node
WORKDIR /app

COPY --from=build --chown=node:node /deploy /app

USER node

ENV NODE_ENV=production
ENV PORT=3100
# Auth is off in this image, so the server refuses to boot on 0.0.0.0 until the
# caller sets SUBSTRATE_ALLOW_UNAUTHENTICATED_HOST=1. Compose does, and publishes
# the port on the host's loopback only.
ENV HOST=0.0.0.0
ENV SUBSTRATE_PLUGIN_DIR=/app
# Who the server writes as while auth is off; it refuses to boot without one.
# With auth on, callers are attributed individually and this is ignored.
ENV SUBSTRATE_SYSTEM_ACTOR=substrate-container
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS --http2-prior-knowledge "http://localhost:${PORT:-3100}/health" || exit 1

CMD ["node", "node_modules/@mnmal-ai/substrate/dist/substrate.js", "serve"]
