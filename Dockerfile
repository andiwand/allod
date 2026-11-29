# syntax=docker/dockerfile:1
# The Allod server: one image for `allod serve` and for imports (`allod photos import …`).
# Node runs the TypeScript sources directly (type stripping), so there is no build step: the
# image holds the workspace sources and their production dependencies.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable
# Manifests first, so dependencies stay cached while sources change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/archive/package.json packages/archive/
COPY apps/photos/server/package.json apps/photos/server/
COPY apps/messages/server/package.json apps/messages/server/
COPY sources/google-takeout/package.json sources/google-takeout/
COPY sources/whatsapp/package.json sources/whatsapp/
COPY server/package.json server/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod
COPY packages/archive/src packages/archive/src
COPY apps/photos/server/src apps/photos/server/src
COPY apps/messages/server/src apps/messages/server/src
COPY sources/google-takeout/src sources/google-takeout/src
COPY sources/whatsapp/src sources/whatsapp/src
COPY server/src server/src

FROM node:${NODE_VERSION}-slim
# perl runs exiftool (bundled by exiftool-vendored); tini forwards signals and reaps processes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends perl tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data /import \
 && chown node:node /data
COPY --from=deps /app /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    ALLOD_PHOTOS=/data/photos
USER node
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

LABEL org.opencontainers.image.title="Allod" \
      org.opencontainers.image.description="Your photos, calendar, notes, documents, mail and messages, owned outright." \
      org.opencontainers.image.source="https://github.com/andiwand/allod" \
      org.opencontainers.image.url="https://andiwand.github.io/allod/"

ENTRYPOINT ["/usr/bin/tini", "--", "node", "--disable-warning=ExperimentalWarning", "/app/server/src/cli.ts"]
CMD ["serve"]
