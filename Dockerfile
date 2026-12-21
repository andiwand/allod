# syntax=docker/dockerfile:1
# The Allod server: one image for `allod serve` (with the web app) and for imports
# (`allod photos import …`, `allod messages import …`, `allod mail …`). Node runs the server's
# TypeScript directly (type stripping); the web app is built with Vite in its own stage.

ARG NODE_VERSION=24

# A small ffmpeg: Allod uses it only to take one frame of a video as a JPEG (server/src/thumbs.ts),
# so it is built with just the demuxers and decoders of the videos phones and cameras make, and
# the JPEG encoder; static, a few megabytes in place of Debian's ffmpeg with its codecs and
# libraries (some 385 MB). Built on the build machine for the target (no emulation, so the arm64
# image doesn't take an hour). The release is pinned by its hash (checked against the signature
# of FFmpeg's release key, FCF986EA15E6E293A5644F10B4322F04D67658D8, when it was chosen).
FROM --platform=$BUILDPLATFORM debian:trixie-slim AS ffmpeg
ARG TARGETARCH
ARG BUILDARCH
ARG FFMPEG_VERSION=9.1
ARG FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils make pkg-config \
      gcc libc6-dev \
      $( [ "$TARGETARCH" = "$BUILDARCH" ] || { [ "$TARGETARCH" = arm64 ] \
           && echo gcc-aarch64-linux-gnu libc6-dev-arm64-cross \
           || echo gcc-x86-64-linux-gnu libc6-dev-amd64-cross; } ) \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSLo ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
 && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c - \
 && tar -xJf ffmpeg.tar.xz --strip-components=1 \
 && rm ffmpeg.tar.xz
RUN set -e; \
    case "$TARGETARCH" in arm64) arch=aarch64 ;; amd64) arch=x86_64 ;; *) echo "no ffmpeg for $TARGETARCH" >&2; exit 1 ;; esac; \
    cross=""; \
    if [ "$TARGETARCH" != "$BUILDARCH" ]; then \
      cross="--enable-cross-compile --cross-prefix=${arch}-linux-gnu- --target-os=linux"; \
    fi; \
    ./configure --prefix=/opt/ffmpeg --arch="$arch" $cross \
      --disable-everything --disable-autodetect --disable-network --disable-doc --disable-debug \
      --enable-small --disable-ffplay --disable-ffprobe --disable-x86asm \
      --enable-protocol=file,pipe \
      --enable-demuxer=mov,matroska,avi,mpegts,mpegps,flv,asf,m4v,h264,hevc \
      --enable-parser=h264,hevc,vp8,vp9,mpeg4video,mpegvideo,mjpeg,h263,vc1 \
      --enable-decoder=h264,hevc,vp8,vp9,mpeg4,mpeg1video,mpeg2video,mjpeg,prores,h263,msmpeg4v3,wmv3,vc1,dvvideo \
      --enable-encoder=mjpeg --enable-muxer=image2 \
      --enable-filter=scale,format,null,setparams --enable-swscale \
      --pkg-config-flags=--static --extra-ldflags=-static \
 && make -j"$(nproc)" \
 && make install
# Built for this machine: it must run (a cross build is tried in the final stage's check).
RUN if [ "$TARGETARCH" = "$BUILDARCH" ]; then /opt/ffmpeg/bin/ffmpeg -hide_banner -version; fi

FROM node:${NODE_VERSION}-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# Build tools, in case a native module (SQLCipher for Signal) has no prebuilt binary here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable
# Every workspace manifest, so the lockfile matches; sources come later and stay cached apart.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/archive/package.json packages/archive/
COPY packages/seal/package.json packages/seal/
COPY packages/web-ui/package.json packages/web-ui/
COPY apps/photos/server/package.json apps/photos/server/
COPY apps/photos/web/package.json apps/photos/web/
COPY apps/messages/server/package.json apps/messages/server/
COPY apps/messages/web/package.json apps/messages/web/
COPY apps/files/server/package.json apps/files/server/
COPY apps/documents/server/package.json apps/documents/server/
COPY apps/documents/web/package.json apps/documents/web/
COPY apps/files/web/package.json apps/files/web/
COPY apps/mail/server/package.json apps/mail/server/
COPY apps/mail/web/package.json apps/mail/web/
COPY apps/notes/server/package.json apps/notes/server/
COPY apps/notes/web/package.json apps/notes/web/
COPY apps/calendar/server/package.json apps/calendar/server/
COPY apps/calendar/web/package.json apps/calendar/web/
COPY apps/contacts/server/package.json apps/contacts/server/
COPY apps/contacts/web/package.json apps/contacts/web/
COPY packages/collections/package.json packages/collections/
COPY sources/files/package.json sources/files/
COPY sources/google-takeout/package.json sources/google-takeout/
COPY sources/whatsapp/package.json sources/whatsapp/
COPY sources/telegram/package.json sources/telegram/
COPY sources/signal/package.json sources/signal/
COPY sources/threema/package.json sources/threema/
COPY sources/mbox/package.json sources/mbox/
COPY sources/imap/package.json sources/imap/
COPY sources/dav/package.json sources/dav/
COPY sources/google-keep/package.json sources/google-keep/
COPY server/package.json server/
COPY server/web/package.json server/web/
COPY desktop/package.json desktop/

FROM base AS web
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@allod/web..."
COPY packages/seal packages/seal
COPY packages/web-ui packages/web-ui
COPY apps/photos/web apps/photos/web
COPY apps/messages/web apps/messages/web
COPY apps/files/web apps/files/web
COPY apps/documents/web apps/documents/web
COPY apps/mail/web apps/mail/web
COPY apps/notes/web apps/notes/web
COPY apps/calendar/web apps/calendar/web
COPY apps/contacts/web apps/contacts/web
COPY server/web server/web
RUN pnpm --filter @allod/web build

FROM base AS deps
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@allod/server..." \
 # The model runtime ships binaries for every system; a Linux image needs only its own.
 && rm -rf node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*/darwin \
           node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*/win32 \
 # The browser runtime's WebAssembly; on the server the model runs with onnxruntime-node.
 && rm -f node_modules/.pnpm/onnxruntime-web@*/node_modules/onnxruntime-web/dist/*.wasm
COPY packages/archive/src packages/archive/src
COPY packages/seal/src packages/seal/src
COPY apps/photos/server/src apps/photos/server/src
COPY apps/messages/server/src apps/messages/server/src
COPY apps/files/server/src apps/files/server/src
COPY apps/documents/server/src apps/documents/server/src
COPY apps/mail/server/src apps/mail/server/src
COPY apps/notes/server/src apps/notes/server/src
COPY apps/calendar/server/src apps/calendar/server/src
COPY apps/contacts/server/src apps/contacts/server/src
COPY packages/collections/src packages/collections/src
COPY sources/files/src sources/files/src
COPY sources/google-takeout/src sources/google-takeout/src
COPY sources/whatsapp/src sources/whatsapp/src
COPY sources/telegram/src sources/telegram/src
COPY sources/signal/src sources/signal/src
COPY sources/threema/src sources/threema/src
COPY sources/mbox/src sources/mbox/src
COPY sources/imap/src sources/imap/src
COPY sources/dav/src sources/dav/src
COPY sources/google-keep/src sources/google-keep/src
COPY server/src server/src

FROM node:${NODE_VERSION}-slim
# perl runs exiftool (bundled by exiftool-vendored); heif-convert reads iPhone photos (HEIC);
# tini forwards signals and reaps processes. ffmpeg (video previews) comes from its own stage.
RUN apt-get update \
 && apt-get install -y --no-install-recommends perl tini libheif-examples \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data /config /import \
 && chown node:node /data /config
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg
RUN ffmpeg -hide_banner -version >/dev/null
COPY --from=deps /app /app
COPY --from=web /app/server/web/dist /app/server/web/dist
COPY --chmod=755 server/docker-entrypoint.sh /usr/local/bin/allod-entrypoint

# File work runs on libuv's threads (4 by default): a long import would keep them, and pages
# that read a few files (contacts, chats) would wait seconds behind it.
ENV NODE_ENV=production \
    UV_THREADPOOL_SIZE=16 \
    PORT=8080 \
    HOST=0.0.0.0 \
    ALLOD_DATA=/data \
    ALLOD_CONFIG=/config \
    ALLOD_IMPORT=/import
USER node
WORKDIR /data
VOLUME ["/data", "/config"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

LABEL org.opencontainers.image.title="Allod" \
      org.opencontainers.image.description="Your photos, calendar, notes, documents, mail and messages, owned outright." \
      org.opencontainers.image.source="https://github.com/andiwand/allod" \
      org.opencontainers.image.url="https://andiwand.github.io/allod/" \
      org.opencontainers.image.licenses="MIT"

# Runs as uid 1000 by default; as root with PUID/PGID it switches to that user (see the script).
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/allod-entrypoint", "node", "--disable-warning=ExperimentalWarning", "/app/server/src/cli.ts"]
CMD ["serve"]
