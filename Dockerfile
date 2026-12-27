# ==========================================
# Build-deps base (shared by builder + prod-deps to avoid duplicate apt layers)
# ==========================================
FROM node:26-trixie-slim AS build-deps-base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
	python3 \
	make \
	g++ \
	&& rm -rf /var/lib/apt/lists/*

# ==========================================
# Build Stage
# ==========================================
FROM build-deps-base AS builder

COPY package*.json ./
COPY .npmrc ./
COPY tools/npm-stub ./tools/npm-stub

ENV NODE_OPTIONS="--max-old-space-size=4096"

RUN npm ci

COPY src ./src
COPY static ./static
COPY data ./data
COPY messages ./messages
COPY project.inlang ./project.inlang
COPY scripts/fix-tv-subtitle-paths.js scripts/reset-admin-password.js scripts/install-stack.js ./scripts/
COPY server.js tsconfig.json vite.config.ts ./

# URL prefix to serve the app under, e.g. /cinephage (empty = served at /).
# SvelteKit fixes it at build time; see src/lib/paths.ts.
ARG BASE_PATH=

# Build-only placeholder: SvelteKit's build evaluates server module top-level
# code (route analysis) with NODE_ENV=production, and the runtime auth secret
# fails closed without one. The real secret is injected at runtime only, so
# this value never reaches a running server (multi-stage build).
# Nothing reads the server source maps at runtime, so they are left out.
RUN BASE_PATH="${BASE_PATH}" BETTER_AUTH_SECRET=build-placeholder-not-used-at-runtime npm run build \
	&& find build -type f -name '*.map' -delete

# ==========================================
# Production Dependencies Stage
# ==========================================
FROM build-deps-base AS prod-deps

COPY package*.json ./
COPY .npmrc ./

# Install only runtime dependencies.
# Keep optional deps, some runtime packages (e.g. impit) ship
# platform-native bindings through optionalDependencies.
# The doc/docs pruning must not touch */dist/* trees: the yaml package ships
# actual code in dist/doc/ (its document AST), required at runtime via
# camoucat (formerly camoufox) - deleting it crashes the server on require.
# better-sqlite3 ships its C sources and a binary for every platform, and impit
# is installed for musl too: only this platform's glibc binaries are kept. The
# last line loads both, so a wrong guess fails the build and not the server.
RUN npm ci --omit=dev --no-audit --no-fund \
	&& find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
	&& rm -rf node_modules/better-sqlite3/deps node_modules/better-sqlite3/src node_modules/impit-linux-*-musl \
	&& find node_modules/better-sqlite3/prebuilds -type f ! -name "linux-$(node -p process.arch).node" -delete \
	&& find node_modules -type d \
		\( -name test -o -name tests -o -name __tests__ -o -name examples -o -name example \
		-o \( \( -name doc -o -name docs \) ! -path '*/dist/*' \) \) \
		-prune -exec rm -rf '{}' + \
	&& find node_modules -name 'lightningcss-linux-x64-musl' -prune -exec rm -rf '{}' + \
	&& find node_modules -type d -empty -delete \
	&& node -e "new (require('better-sqlite3'))(':memory:').close(); new (require('impit').Impit)()"

# ==========================================
# Jellyfin Plugin Stage
# ==========================================
# Builds the plugin package the app serves from /api/jellyfin-plugin/. Python is
# only present to assemble the zip and repository manifest (package.py).
FROM mcr.microsoft.com/dotnet/sdk:11.0 AS jellyfin-plugin
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY jellyfin-plugin/ ./
ARG JELLYFIN_PLUGIN_ABI=12.4.0.0
RUN VERSION="$(tr -d '[:space:]' < VERSION)" \
	&& dotnet publish Cinephage.Plugin.Jellyfin.csproj -c Release -o /out/publish \
		-p:Version="${VERSION}" --nologo \
	&& python3 package.py /out/publish dist "${VERSION}" "${JELLYFIN_PLUGIN_ABI}"

# ==========================================
# Runtime Stage
# ==========================================
FROM node:26-trixie-slim AS runner
WORKDIR /app

# Changes once a week in CI (docker-build.yml), so the package layer below is
# cached between builds but still picks up Debian security updates.
# GTK is only there for the captcha browser, which never shows the Adwaita icons.
ARG APT_REFRESH=
RUN echo "APT_REFRESH=${APT_REFRESH}" \
	&& sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
	&& apt-get update && apt-get install -y --no-install-recommends \
	ffmpeg \
	mesa-va-drivers \
	$([ "$(dpkg --print-architecture)" = amd64 ] && echo intel-media-va-driver-non-free) \
	tesseract-ocr \
	tesseract-ocr-eng \
	tesseract-ocr-fra \
	tesseract-ocr-deu \
	tesseract-ocr-spa \
	tesseract-ocr-rus \
	gosu \
	libgtk-3-0 \
	libx11-xcb1 \
	libasound2 \
	xvfb \
	curl \
	ca-certificates \
	&& rm -rf /var/lib/apt/lists/* /usr/share/icons/Adwaita

# Runtime does not need npm tooling; remove to shrink attack surface and CVE footprint.
RUN rm -rf /usr/local/lib/node_modules/npm \
	&& rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# Pre-create config directories; ownership is fixed at runtime by entrypoint
RUN mkdir -p /config/data /config/cache

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/build ./build
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/server.js ./server.js
COPY --from=builder /app/scripts ./scripts
COPY --from=jellyfin-plugin /src/dist ./jellyfin-plugin/dist
# Only the bundled read-only assets the entrypoint syncs. Copying all of
# /app/data would ship a developer checkout's database, logs and backups if
# the .dockerignore re-includes ever drift. Channel logos are fetched into
# the config volume at runtime, so they are deliberately not bundled.
COPY --from=builder /app/data/indexers ./bundled-data/indexers
COPY --from=builder /app/data/external-lists ./bundled-data/external-lists
# Camoucat (formerly Camoufox) shadow-unlock addon (loaded at runtime for Cloudflare Turnstile solving)
COPY --from=builder /app/src/lib/server/captcha/browser/addon ./camoufox-addon
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/cinephage-entrypoint
COPY --chmod=755 docker-script-runner.sh /usr/local/bin/cinephage-script
RUN ln -sf /usr/local/bin/cinephage-script /usr/local/bin/cine-run

# Build metadata stays below every slow layer: it changes on each build, and
# anything after it is rebuilt here and downloaded again by users.
ARG APP_VERSION=dev
ARG APP_SOURCE=https://github.com/Cinephage/Cinephage
ARG VCS_REF=unknown
ARG BUILD_CREATED=unknown
ENV APP_VERSION=${APP_VERSION}
ENV APP_COMMIT=${VCS_REF}
# Informational copy of the build-time BASE_PATH (changing it at runtime has no
# effect on routing); the healthcheck below uses it to find /api/health.
ARG BASE_PATH=
ENV CINEPHAGE_BASE_PATH=${BASE_PATH}
RUN printf '%s\n' "$APP_VERSION" > /app/version.txt

LABEL org.opencontainers.image.title='Cinephage' \
	org.opencontainers.image.description='Self-hosted media management application' \
	org.opencontainers.image.source="${APP_SOURCE}" \
	org.opencontainers.image.revision="${VCS_REF}" \
	org.opencontainers.image.created="${BUILD_CREATED}" \
	org.opencontainers.image.version="${APP_VERSION}"

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=2048" \
    HOST=0.0.0.0 \
    PORT=3000 \
    BODY_SIZE_LIMIT=10M \
    FFPROBE_PATH=/usr/bin/ffprobe \
    DATA_DIR=/config/data \
    INDEXER_DEFINITIONS_PATH=/config/data/indexers/definitions \
    EXTERNAL_LISTS_PRESETS_PATH=/config/data/external-lists/presets

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=10m --retries=3 \
  CMD node -e "const port=process.env.PORT||3000;fetch('http://127.0.0.1:'+port+(process.env.CINEPHAGE_BASE_PATH||'').replace(/\/+$/,'')+'/api/health',{signal:AbortSignal.timeout(9000)}).then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/cinephage-entrypoint"]
CMD ["node", "server.js"]
