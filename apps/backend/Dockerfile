# syntax=docker/dockerfile:1
#
# KTE Jegyportál backend image. BUILD CONTEXT = THE REPO ROOT (npm workspaces share one lockfile):
#
#   docker build -f apps/backend/Dockerfile --target runtime -t kte-backend .
#   docker build -f apps/backend/Dockerfile --target tools   -t kte-backend-tools .
#
# Targets:
#   runtime (default, last stage)  slim image, `node dist/main.js`, production dependencies only
#   tools                          full dependencies + src + ts-node, for `npm run seed` / `seed:demo`
#
# bcrypt is a native module: everything is installed and built INSIDE the image, on the target
# architecture (arm64 on the Oracle VM). Nothing is copied from the host's node_modules.

ARG NODE_VERSION=24

# ---------- deps: all dependencies (dev included), native modules built here ----------
FROM node:${NODE_VERSION}-bookworm AS deps
WORKDIR /repo
# Only the manifests first, so the install layer is cached until a package.json / the lockfile changes.
COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/package.json
# The lockfile covers every workspace, so the frontend manifest must exist too (its deps are not installed).
COPY apps/frontend/package.json apps/frontend/package.json
RUN npm ci --workspace=apps/backend --include-workspace-root --no-audit --no-fund

# ---------- build: nest build -> apps/backend/dist ----------
FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/backend/tsconfig.json apps/backend/tsconfig.build.json apps/backend/nest-cli.json apps/backend/
COPY apps/backend/src apps/backend/src
WORKDIR /repo/apps/backend
RUN npx nest build

# ---------- prod-deps: production dependencies only (bcrypt rebuilt for this arch) ----------
FROM node:${NODE_VERSION}-bookworm AS prod-deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/package.json
COPY apps/frontend/package.json apps/frontend/package.json
RUN npm ci --workspace=apps/backend --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# ---------- tools: one-off commands (migration:run, seed, seed:demo) ----------
# Keeps src, tsconfig and ts-node. Never started as a long-running service.
FROM build AS tools
ENV NODE_ENV=production
WORKDIR /repo/apps/backend
CMD ["npm", "run", "seed"]

# ---------- runtime: the service (default target) ----------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo/apps/backend
COPY --from=prod-deps /repo/node_modules /repo/node_modules
COPY --from=prod-deps /repo/apps/backend/package.json ./package.json
COPY --from=build /repo/apps/backend/dist ./dist
# Workspace-local node_modules only exists when npm could not hoist something.
RUN --mount=type=bind,from=prod-deps,source=/repo/apps/backend,target=/mnt/pd \
    if [ -d /mnt/pd/node_modules ]; then cp -a /mnt/pd/node_modules ./node_modules; fi
USER node
EXPOSE 3000
# Apply pending migrations, then start. Migrations are plain compiled JS in dist/, so no ts-node is needed.
CMD ["sh", "-c", "node ../../node_modules/typeorm/cli.js migration:run -d dist/database/data-source.js && exec node dist/main.js"]
