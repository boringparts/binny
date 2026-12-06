# syntax=docker/dockerfile:1.7

FROM node-bookworm-slim AS build

COPY --from=pnpm-release /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s /opt/pnpm/pnpm "/usr/local/bin/$bin"; done
WORKDIR /workspace
COPY . .
RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  pnpm install --frozen-lockfile --store-dir=/pnpm/store \
    --filter @binny/bin-browser-session-fixture... --filter '!binny' \
  && pnpm --filter @binny/bin-browser-session-fixture... build \
  && pnpm --filter @binny/bin-browser-session-fixture --prod deploy /bin-deploy \
  && test -f /bin-deploy/dist/index.js

FROM binny/runtime:browser-v1

ENV BINNY_BIN_ENTRY=/app/bin/dist/index.js
WORKDIR /app/binny-runtime
COPY --from=build --chown=node:node /bin-deploy /app/bin
