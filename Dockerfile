# syntax=docker/dockerfile:1

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# hadolint ignore=DL3008
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Readable for the runtime user whatever permissions the source folder has (for example a clone made with umask 077).
COPY --chmod=a+rX package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
  && ./node_modules/.bin/playwright-core install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* \
  && chown -R node:node /ms-playwright

FROM base AS test

COPY --chmod=a+rX tsconfig.json tsconfig.test.json ./
COPY --chmod=a+rX src ./src
COPY --chmod=a+rX test ./test

USER 1000:1000

ENV NODE_ENV=test

CMD ["npm", "test"]

FROM base AS production

COPY --chmod=a+rX src ./src

USER 1000:1000

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=8090

EXPOSE 8090
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8090/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/server/index.ts"]
