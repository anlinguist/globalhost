# globalhost-ghost: the G.Host chat backend (ADR-0024).
# Build from the repo root:
#   docker build -f packages/ghost/Dockerfile -t ghost .
#
# Base images are pinned by multi-arch index digest (the same ones as packages/token-broker); Renovate bumps them.

# --- build: compile TypeScript with the workspace's locked toolchain ---
FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS build
WORKDIR /src
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ghost/package.json packages/ghost/
COPY packages/access-guard/package.json packages/access-guard/
COPY packages/sanitize/package.json packages/sanitize/
COPY packages/roles/package.json packages/roles/
COPY packages/core/package.json packages/core/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter globalhost --filter @globalhost/ghost...
COPY packages/access-guard/tsconfig.json packages/access-guard/tsconfig.build.json packages/access-guard/
COPY packages/access-guard/src packages/access-guard/src
COPY packages/sanitize/tsconfig.json packages/sanitize/tsconfig.build.json packages/sanitize/
COPY packages/sanitize/src packages/sanitize/src
COPY packages/core packages/core
COPY packages/roles/tsconfig.json packages/roles/tsconfig.build.json packages/roles/
COPY packages/roles/src packages/roles/src
COPY packages/roles/prompts packages/roles/prompts
COPY packages/ghost/tsconfig.json packages/ghost/tsconfig.build.json packages/ghost/
COPY packages/ghost/src packages/ghost/src
RUN pnpm --filter @globalhost/ghost... build \
 && pnpm --filter @globalhost/ghost deploy --legacy --prod --ignore-scripts /out \
 && find /out/node_modules/@globalhost -name '*.map' -delete

# --- runtime: distroless Node 24, non-root, compiled JS, production dependencies, and the role's skill ---
FROM gcr.io/distroless/nodejs24-debian12:nonroot@sha256:14d42e2511532589a7c7e01a753667a74fcc96266e137e8125006b87b0c32d0a
WORKDIR /app
ENV NODE_ENV=production
ENV GHOST_SKILL_DIR=/app/skills/ghost
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /src/packages/ghost/dist ./dist
COPY skills/ghost ./skills/ghost
USER nonroot
EXPOSE 8080
CMD ["dist/main.js"]
