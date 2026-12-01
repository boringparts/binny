# syntax=docker/dockerfile:1.7

ARG RUNTIME_LIGHTWEIGHT_IMAGE=binny/source-adapter-runtime:lightweight-v1

FROM node-bookworm-slim AS build

# Keep the package manager version aligned with the repository lockfile.
COPY --from=pnpm-release /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s /opt/pnpm/pnpm "/usr/local/bin/$bin"; done
WORKDIR /workspace
COPY . .
RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  pnpm install --frozen-lockfile --store-dir=/pnpm/store \
    --filter @binny/source-adapter-github-releases... --filter '!binny'
RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  PNPM_CONFIG_STORE_DIR=/pnpm/store \
  pnpm --filter @binny/source-adapter-github-releases... build \
  && pnpm --filter @binny/source-adapter-github-releases --prod deploy /adapter-deploy

FROM ${RUNTIME_LIGHTWEIGHT_IMAGE}

ENV BINNY_SOURCE_ADAPTER_ENTRY=/app/adapter/dist/index.js
WORKDIR /app
COPY --from=build --chown=node:node /adapter-deploy /app/adapter
USER node
