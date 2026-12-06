# syntax=docker/dockerfile:1.7

ARG RUNTIME_LIGHTWEIGHT_IMAGE=binny/runtime:lightweight-v1

FROM node-bookworm-slim AS build

# Keep the package manager version aligned with the repository lockfile.
COPY --from=pnpm-release /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s /opt/pnpm/pnpm "/usr/local/bin/$bin"; done
WORKDIR /workspace
COPY . .
RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  pnpm install --frozen-lockfile --store-dir=/pnpm/store \
    --filter @binny/bin-github-releases... --filter '!binny'
RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  PNPM_CONFIG_STORE_DIR=/pnpm/store \
  pnpm --filter @binny/bin-github-releases... build \
  && pnpm --filter @binny/bin-github-releases --prod deploy /bin-deploy

FROM ${RUNTIME_LIGHTWEIGHT_IMAGE}

ENV BINNY_BIN_ENTRY=/app/bin/dist/index.js
WORKDIR /app
COPY --from=build --chown=node:node /bin-deploy /app/bin
USER node
