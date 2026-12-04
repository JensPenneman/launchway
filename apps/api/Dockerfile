# syntax=docker/dockerfile:1
# Control-plane image: the API plus the built web UI.
# Build from the repository root:  docker build -f apps/api/Dockerfile -t launchway .

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-alpine AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    TURBO_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

FROM base AS build
# Dependencies first (manifests + lockfile only) so source changes keep this layer cached.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --offline --ignore-scripts
# Builds contracts, the API and the web UI (which generates its client from the API's OpenAPI document).
RUN pnpm turbo run build --filter=@launchway/api --filter=@launchway/web
# Self-contained directory with production dependencies only. Workspace packages are injected
# (copied with their own dependencies) for this step only; development keeps them symlinked.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter=@launchway/api deploy --prod --ignore-scripts --config.inject-workspace-packages=true /out

FROM node:${NODE_VERSION}-alpine AS runtime
ARG LAUNCHWAY_VERSION=edge
LABEL org.opencontainers.image.title="Launchway" \
      org.opencontainers.image.description="Launchway control plane: REST API and web UI" \
      org.opencontainers.image.source="https://github.com/JensPenneman/launchway" \
      org.opencontainers.image.licenses="Apache-2.0"
# npm, npx, corepack and yarn come with the base image, but nothing in this image runs them: they
# are removed, and with them the dependencies npm bundles.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-v* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
# Fixes for known faults of high severity that the base image of the day does not carry yet:
# libssl3 and libcrypto3 3.5.10 (CVE-2026-124709, CVE-2026-107494) and busybox, busybox-binsh and
# ssl_client 1.37.0-r32 (CVE-2026-140044). Remove this step when the node alpine base image
# ships them.
RUN apk upgrade --no-cache libssl3 libcrypto3 busybox busybox-binsh ssl_client
ENV NODE_ENV=production \
    LAUNCHWAY_BUILD_VERSION=${LAUNCHWAY_VERSION} \
    LAUNCHWAY_WEB_ROOT=/app/web
WORKDIR /app
# Files stay owned by root and read-only for the runtime user; compose runs with read_only: true.
COPY --from=build /out ./
COPY --from=build /repo/apps/web/dist ./web
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/index.js"]
