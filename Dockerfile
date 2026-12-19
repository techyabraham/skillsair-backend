FROM node:20-alpine AS builder
WORKDIR /app
# Retry dropped registry connections (ECONNRESET) instead of failing the deployment.
ENV npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 \
    npm_config_maxsockets=6
COPY package*.json ./
# Keep downloaded packages between builds (BuildKit cache) and retry the whole install:
# a busy server can drop one large download after many minutes, and a retry then only
# fetches what is still missing.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    for attempt in 1 2 3; do npm ci --include=dev --prefer-offline && exit 0; \
      echo "npm ci failed (attempt $attempt of 3), retrying in 20s"; sleep 20; done; exit 1
COPY . .
RUN npm run build
# The runtime stage reuses these packages (without the build-only ones) instead of
# downloading everything a second time.
RUN npm prune --omit=dev && npm cache clean --force

FROM node:20-alpine AS production
WORKDIR /app
COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/pulse-app ./pulse-app
COPY --from=builder /app/tsconfig.json ./tsconfig.json
ENV PAYLOAD_CONFIG_PATH=/app/dist/payload.config.js
ENV NODE_ENV=production
EXPOSE 3001
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3001/health',(r)=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "dist/server.js"]
