# AoN Role Bot: one process (Discord bot, workers, dashboard, /healthz). No build step: TypeScript runs through `tsx`.
# Build, run, verification status and rollback: docs/CONTAINER.md
ARG NODE_IMAGE=node:22.24.0-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
# Manifests first, so the dependency layer is reused while only source files change. Everything installed comes from the lockfile.
COPY package.json package-lock.json ./
COPY packages/aon-client/package.json ./packages/aon-client/
COPY packages/bot/package.json ./packages/bot/
COPY packages/core/package.json ./packages/core/
COPY packages/db/package.json ./packages/db/
COPY packages/sync/package.json ./packages/sync/
COPY packages/web/package.json ./packages/web/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# Application files stay owned by root: the bot's user can read them and cannot change them.
COPY packages ./packages
COPY scripts ./scripts
ENV NODE_ENV=production
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
# The healthcheck reads the SAME variables as the application, in the same order (SERVER_PORT, then PORT, then 8080): see packages/bot/src/config.ts.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.SERVER_PORT||process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# `node` itself is PID 1 and receives SIGTERM directly (no npm / npx wrapper in between).
CMD ["node", "--import", "tsx", "packages/bot/src/main.ts"]
