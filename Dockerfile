# Multi-stage build for amd64 and arm64. The runtime image holds three build outputs and no npm packages.

FROM node:24-slim AS builder
WORKDIR /app
# Same version as "packageManager" in package.json.
RUN npm install -g pnpm@12.11.2
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY apps/ apps/
COPY packages/ packages/
COPY assets/ assets/
RUN pnpm build

FROM node:24-slim AS runtime
RUN groupadd --system --gid 10001 jtsync \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin jtsync \
 && install -d -o jtsync -g jtsync -m 0700 /data
WORKDIR /app
# Owned by root: the service user can read the application but never change it.
COPY --from=builder /app/dist/sync/jt-sync.mjs /app/dist/sync/jt-sync.mjs
COPY --from=builder /app/dist/ui/server.mjs /app/dist/ui/server.mjs
COPY --from=builder /app/dist/ui/web/ /app/dist/ui/web/
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    JT_SYNC_DATA_DIR=/data \
    JT_SYNC_ENGINE_BUNDLE=/app/dist/sync/jt-sync.mjs
USER jtsync
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/app/dist/ui/server.mjs"]
