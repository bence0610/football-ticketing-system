# syntax=docker/dockerfile:1
#
# KTE Jegyportál frontend + Caddy image. BUILD CONTEXT = THE REPO ROOT:
#
#   docker build -f apps/frontend/Dockerfile --build-arg STRIPE_PUBLISHABLE_KEY=pk_test_... -t kte-web .
#
# The Stripe publishable key is public by design, but it is still injected at build time so that
# apps/frontend/src/environments/environment.prod.ts stays untouched in git: the placeholder is
# replaced with sed on the copy inside the image only.

ARG NODE_VERSION=24
ARG CADDY_VERSION=2

FROM node:${NODE_VERSION}-bookworm AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/frontend/package.json apps/frontend/package.json
COPY apps/backend/package.json apps/backend/package.json
RUN npm ci --workspace=apps/frontend --include-workspace-root --no-audit --no-fund

COPY tsconfig.base.json ./
COPY apps/frontend/angular.json apps/frontend/tsconfig.json apps/frontend/tsconfig.app.json apps/frontend/
COPY apps/frontend/src apps/frontend/src

ARG STRIPE_PUBLISHABLE_KEY
RUN set -eu; \
    f=apps/frontend/src/environments/environment.prod.ts; \
    case "${STRIPE_PUBLISHABLE_KEY:-}" in \
      pk_test_*) ;; \
      *) echo "ERROR: --build-arg STRIPE_PUBLISHABLE_KEY must be a Stripe TEST key (pk_test_...)." >&2; exit 1 ;; \
    esac; \
    grep -q "pk_live_replace_me" "$f" || { echo "ERROR: placeholder not found in $f" >&2; exit 1; }; \
    sed -i "s|pk_live_replace_me|${STRIPE_PUBLISHABLE_KEY}|" "$f"; \
    grep -q "${STRIPE_PUBLISHABLE_KEY}" "$f"

# apps/frontend/angular.json has no "fileReplacements" for the production configuration, so a plain
# `ng build --configuration production` bundles src/environments/environment.ts (the DEV values:
# apiUrl http://localhost:3000/api) and never reads environment.prod.ts. fileReplacements cannot be
# added either: environment.prod.ts imports the AppEnvironment interface from './environment', which
# would then point at itself. So, on the copy inside the image only (git is untouched), environment.ts
# is rebuilt as: its own interface + the values of environment.prod.ts.
WORKDIR /repo/apps/frontend
RUN set -eu; \
    node -e " \
      const fs = require('fs'); \
      const d = 'src/environments/'; \
      const base = fs.readFileSync(d + 'environment.ts', 'utf8'); \
      const prod = fs.readFileSync(d + 'environment.prod.ts', 'utf8'); \
      const iface = base.slice(0, base.indexOf('export const environment')); \
      const body = prod.split(String.fromCharCode(10)).filter((l) => !l.startsWith('import ')).join(String.fromCharCode(10)); \
      fs.writeFileSync(d + 'environment.ts', iface + body); \
    "; \
    cat src/environments/environment.ts; \
    npx ng build --configuration production; \
    if grep -rq "localhost:3000" dist/kte-frontend/browser; then echo "ERROR: dev environment is in the bundle" >&2; exit 1; fi; \
    grep -rq "${STRIPE_PUBLISHABLE_KEY}" dist/kte-frontend/browser

# ---------- Caddy serves the SPA; the Caddyfile is mounted by docker-compose.prod.yml ----------
FROM caddy:${CADDY_VERSION} AS web
COPY --from=build /repo/apps/frontend/dist/kte-frontend/browser /srv
