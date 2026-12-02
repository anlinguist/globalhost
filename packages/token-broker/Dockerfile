# token-broker: GitHub OIDC in, one repository's App installation token out (ADR-0022 §2).
# Build from the repo root:
#   docker build -f packages/token-broker/Dockerfile -t token-broker .
#
# Base images are pinned by multi-arch index digest (the same ones as packages/access-guard); Renovate bumps them.

# --- build: compile TypeScript with the workspace's locked toolchain ---
FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS build
WORKDIR /src
# corepack fetches the pnpm version (and checks the sha512) pinned in package.json#packageManager.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/token-broker/package.json packages/token-broker/
# Root devDependencies (typescript, @types/node) and the broker's one runtime dependency (zod).
RUN pnpm install --frozen-lockfile --ignore-scripts --filter globalhost --filter @globalhost/token-broker
COPY packages/token-broker/tsconfig.json packages/token-broker/tsconfig.build.json packages/token-broker/
COPY packages/token-broker/src packages/token-broker/src
RUN pnpm --filter @globalhost/token-broker build \
 && find packages/token-broker/dist -type f ! -name '*.js' -delete \
 && pnpm --filter @globalhost/token-broker deploy --legacy --prod --ignore-scripts /out

# --- runtime: distroless Node 24, non-root, compiled JS and production dependencies only ---
FROM gcr.io/distroless/nodejs24-debian12:nonroot@sha256:14d42e2511532589a7c7e01a753667a74fcc96266e137e8125006b87b0c32d0a
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /src/packages/token-broker/dist ./dist
USER nonroot
EXPOSE 8080
# The distroless entrypoint is node; this is the script it runs.
CMD ["dist/main.js"]
