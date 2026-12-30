# The hosted TURN server: API, TURN Studio (/studio/) and the visitor web app (/) in one process.
# Everything it stores is in /data, which must be a volume. Settings: docs/DEPLOYMENT.md
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY . .
RUN npm ci && npm run build:server

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    TURN_ENV=production \
    TURN_DATA_DIR=/data \
    TURN_WEB_DIR=/app/web \
    TURN_STUDIO_DIR=/app/studio \
    TURN_MAP_ASSETS_DIR=/app/map \
    PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /src/dist/server ./
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.mjs"]
