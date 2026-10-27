# Build context is the repo root: the proxy imports ../extension/lib/logic.js.
FROM oven/bun:1.3.3-slim

WORKDIR /app
COPY extension/lib/logic.js ./extension/lib/logic.js
COPY proxy/ ./proxy/

WORKDIR /app/proxy
ENV NODE_ENV=production PORT=8080
USER bun
EXPOSE 8080
CMD ["bun", "server.ts"]
