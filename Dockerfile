# syntax=docker/dockerfile:1.7

FROM node-bookworm-slim AS build

# Install the same native pnpm release that packageManager declares.
COPY --from=pnpm-release /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s /opt/pnpm/pnpm "/usr/local/bin/$bin"; done
WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.json ./
COPY apps/cli/package.json apps/cli/turbo.json apps/cli/
COPY packages/api/package.json packages/api/turbo.json packages/api/
COPY packages/contracts/package.json packages/contracts/turbo.json packages/contracts/
COPY packages/core/package.json packages/core/turbo.json packages/core/
COPY packages/db/package.json packages/db/turbo.json packages/db/
COPY packages/server/package.json packages/server/turbo.json packages/server/
COPY packages/tooling-config/package.json packages/tooling-config/

RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  pnpm install --frozen-lockfile --store-dir=/pnpm/store

COPY apps/cli apps/cli
COPY packages/api packages/api
COPY packages/contracts packages/contracts
COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/server packages/server
COPY packages/tooling-config packages/tooling-config

RUN --mount=type=cache,id=binny-pnpm-v12,target=/pnpm/store,sharing=locked \
  PNPM_CONFIG_STORE_DIR=/pnpm/store \
  pnpm exec turbo run build --filter=@binny/server --filter=@boringparts/binny \
  && pnpm install --prod --offline --frozen-lockfile --store-dir=/pnpm/store \
  && rm -f packages/*/dist/*.test.*

FROM build AS acceptance

COPY scripts/browser-session-source.ts scripts/binny-e2e-rss-source.ts scripts/binny-e2e-builtin-sources.ts scripts/binny-e2e-heartbeat-proxy.ts scripts/

EXPOSE 3000
CMD ["node", "packages/server/dist/index.js"]

FROM node-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /workspace

COPY --from=build /workspace/package.json /workspace/package.json
COPY --from=build /workspace/node_modules /workspace/node_modules
COPY --from=build /workspace/apps/cli/package.json /workspace/apps/cli/package.json
COPY --from=build /workspace/apps/cli/dist /workspace/apps/cli/dist
COPY --from=build /workspace/apps/cli/node_modules /workspace/apps/cli/node_modules
COPY --from=build /workspace/packages/contracts/package.json /workspace/packages/contracts/package.json
COPY --from=build /workspace/packages/contracts/dist /workspace/packages/contracts/dist
COPY --from=build /workspace/packages/contracts/node_modules /workspace/packages/contracts/node_modules
COPY --from=build /workspace/packages/db/package.json /workspace/packages/db/package.json
COPY --from=build /workspace/packages/db/dist /workspace/packages/db/dist
COPY --from=build /workspace/packages/db/migrations /workspace/packages/db/migrations
COPY --from=build /workspace/packages/db/node_modules /workspace/packages/db/node_modules
COPY --from=build /workspace/packages/core/package.json /workspace/packages/core/package.json
COPY --from=build /workspace/packages/core/dist /workspace/packages/core/dist
COPY --from=build /workspace/packages/core/node_modules /workspace/packages/core/node_modules
COPY --from=build /workspace/packages/api/package.json /workspace/packages/api/package.json
COPY --from=build /workspace/packages/api/dist /workspace/packages/api/dist
COPY --from=build /workspace/packages/api/node_modules /workspace/packages/api/node_modules
COPY --from=build /workspace/packages/server/package.json /workspace/packages/server/package.json
COPY --from=build /workspace/packages/server/dist /workspace/packages/server/dist
COPY --from=build /workspace/packages/server/node_modules /workspace/packages/server/node_modules

EXPOSE 3000
CMD ["node", "packages/server/dist/index.js"]
