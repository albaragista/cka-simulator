# syntax=docker/dockerfile:1.7

ARG NODE_IMAGE=node:22.15.0-bookworm-slim
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.27.5-alpine

# -----------------------------------------------------------------------------
# Stage 1: Base Node runtime (Node >= 22.13 required for node:sqlite,
# --experimental-strip-types, and Vite 8 / Rolldown).
# -----------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
WORKDIR /app

# -----------------------------------------------------------------------------
# Stage 2: Install all workspace dependencies (compiles native node-pty addon)
# -----------------------------------------------------------------------------
FROM base AS deps
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY packages/backend/package.json packages/backend/package.json
COPY packages/content/package.json packages/content/package.json
COPY apps/web/package.json apps/web/package.json

RUN npm ci

# -----------------------------------------------------------------------------
# Stage 3: Build @cka/web static production bundle
# -----------------------------------------------------------------------------
FROM deps AS web-build
ARG VERCEL_ENV
ARG VERCEL_URL
ARG VERCEL_BRANCH_URL
ARG VITE_ALLOWED_PREVIEW_ORIGINS
ARG VITE_API_BASE_URL
ARG VITE_WS_BASE_URL
ARG VITE_PREVIEW_API_BASE_URL
ARG VITE_PREVIEW_WS_BASE_URL
ENV VERCEL_ENV=${VERCEL_ENV} \
    VERCEL_URL=${VERCEL_URL} \
    VERCEL_BRANCH_URL=${VERCEL_BRANCH_URL} \
    VITE_ALLOWED_PREVIEW_ORIGINS=${VITE_ALLOWED_PREVIEW_ORIGINS} \
    VITE_API_BASE_URL=${VITE_API_BASE_URL} \
    VITE_WS_BASE_URL=${VITE_WS_BASE_URL} \
    VITE_PREVIEW_API_BASE_URL=${VITE_PREVIEW_API_BASE_URL} \
    VITE_PREVIEW_WS_BASE_URL=${VITE_PREVIEW_WS_BASE_URL}
COPY tsconfig.json ./
COPY packages/content packages/content
COPY apps/web apps/web

RUN npm run build -w @cka/web

# -----------------------------------------------------------------------------
# Stage 4: Prune devDependencies for minimal runtime node_modules
# -----------------------------------------------------------------------------
FROM deps AS prod-deps
RUN npm prune --omit=dev

# -----------------------------------------------------------------------------
# Stage 5: Non-root static web frontend + reverse proxy (@cka/web)
# -----------------------------------------------------------------------------
FROM ${NGINX_IMAGE} AS web
COPY --chown=101:101 docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build --chown=101:101 /app/apps/web/dist /usr/share/nginx/html

USER 101
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]

# -----------------------------------------------------------------------------
# Stage 6 (default target): Non-root Node backend runtime (@cka/backend)
# -----------------------------------------------------------------------------
FROM base AS backend

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5174 \
    CKA_DB_PATH=/app/.cka/simulator.db

RUN mkdir -p /app/.cka /app/lab-workspace /home/node/.cka-simulator/kubeconfigs \
    && chown -R node:node /app /home/node/.cka-simulator

COPY --chown=node:node package.json package-lock.json CHANGELOG.md ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node packages/backend/package.json ./packages/backend/package.json
COPY --chown=node:node packages/backend/src ./packages/backend/src
COPY --chown=node:node packages/content/package.json ./packages/content/package.json
COPY --chown=node:node packages/content/src ./packages/content/src
COPY --chown=node:node apps/web/package.json ./apps/web/package.json
COPY --from=web-build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --chown=node:node content ./content
COPY --chown=node:node vendor ./vendor

USER node
EXPOSE 5174

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5174) + '/api/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"]

CMD ["node", "--experimental-strip-types", "packages/backend/src/cli.ts", "serve"]
