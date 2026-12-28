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
# is installed for musl too: only this platform's glibc binaries are kept.
# Also gone: TypeScript sources, READMEs (licences stay), Playwright's trace
# viewer and recorder, a second copy of xml2js and the icons of ua-parser-js.
# The last line loads what was cut into, so a wrong guess fails the build and
# not the server.
RUN npm ci --omit=dev --no-audit --no-fund \
	&& find node_modules -type f \( -name '*.map' -o -name '*.ts' -o -name '*.mts' -o -name '*.cts' \
		-o -name '*.h' -o -name '*.hpp' -o \( -iname '*.md' ! -iname '*licen[cs]e*' ! -iname '*notice*' \) \) -delete \
	&& rm -rf node_modules/playwright-core/lib/vite node_modules/xml2js/lib/xml2js.bc.js node_modules/ua-parser-js/dist/icons \
	&& rm -rf node_modules/better-sqlite3/deps node_modules/better-sqlite3/src node_modules/impit-linux-*-musl \
	&& find node_modules/better-sqlite3/prebuilds -type f ! -name "linux-$(node -p process.arch).node" -delete \
	&& find node_modules -type d \
		\( -name test -o -name tests -o -name __tests__ -o -name examples -o -name example \
		-o \( \( -name doc -o -name docs \) ! -path '*/dist/*' \) \) \
		-prune -exec rm -rf '{}' + \
	&& find node_modules -name 'lightningcss-linux-x64-musl' -prune -exec rm -rf '{}' + \
	&& find node_modules -type d -empty -delete \
	&& node -e "new (require('better-sqlite3'))(':memory:').close(); new (require('impit').Impit)(); require('playwright-core')"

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
# FFmpeg Stage
# ==========================================
# Debian's ffmpeg brings about 200 MB of libraries for formats and devices the
# app never uses. This is the same source package, with Debian's own security
# patches, built with what the app needs. Decoders and containers written in
# ffmpeg itself are all in; only external libraries are chosen here.
FROM debian:trixie-slim AS ffmpeg
WORKDIR /src
ARG APT_REFRESH=
RUN echo "APT_REFRESH=${APT_REFRESH}" \
	&& sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
	&& apt-get update && apt-get install -y --no-install-recommends \
	build-essential \
	cmake \
	dpkg-dev \
	nasm \
	pkg-config \
	libass-dev \
	libbz2-dev \
	libdav1d-dev \
	libdrm-dev \
	libffmpeg-nvenc-dev \
	liblzma-dev \
	libssl-dev \
	libva-dev \
	$([ "$(dpkg --print-architecture)" = amd64 ] && echo libvpl-dev) \
	libx264-dev \
	libxml2-dev \
	libzimg-dev \
	libzvbi-dev \
	zlib1g-dev \
	&& apt-get source ffmpeg chromaprint \
	&& rm -rf /var/lib/apt/lists/*
# Chromaprint (intro detection) with its built-in FFT: Debian's one needs a
# second copy of ffmpeg's libraries.
RUN cd chromaprint-*/ \
	&& cmake -B out -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DFFT_LIB=kissfft \
		-DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_INSTALL_LIBDIR=lib . \
	&& cmake --build out -j"$(nproc)" \
	&& cmake --install out --strip && ldconfig \
	&& DESTDIR=/out cmake --install out --strip
RUN cd ffmpeg-*/ \
	&& ./configure --prefix=/usr/local --toolchain=hardened --enable-gpl --enable-version3 \
		--disable-autodetect --disable-debug --disable-doc --disable-ffplay \
		--disable-static --enable-shared \
		--enable-bzlib --enable-iconv --enable-lzma --enable-zlib \
		--enable-openssl --enable-libxml2 \
		--enable-chromaprint --enable-libass --enable-libdav1d --enable-libfontconfig \
		--enable-libfreetype --enable-libx264 --enable-libzimg --enable-libzvbi \
		--enable-libdrm --enable-vaapi \
		$([ "$(dpkg --print-architecture)" = amd64 ] && echo --enable-libvpl) \
		--enable-ffnvcodec --enable-cuvid --enable-nvdec --enable-nvenc \
	&& make -j"$(nproc)" \
	&& make install DESTDIR=/out \
	&& rm -rf /out/usr/local/include /out/usr/local/share /out/usr/local/lib/pkgconfig
RUN for package in ffmpeg chromaprint; do \
		install -D -m 644 "$package"-*/debian/copyright "/out/usr/local/share/doc/$package/copyright" || exit 1; \
	done

# ==========================================
# Mesa Stage
# ==========================================
# Mesa draws WebGL for the captcha browser and converts video on AMD cards.
# Debian's needs LLVM, 195 MB with it. This is the same source package with the
# simple software renderer (softpipe) and AMD's own shader compiler instead,
# as one package that stands for Debian's, so apt installs none of them.
FROM debian:trixie-slim AS mesa
WORKDIR /src
ARG APT_REFRESH=
RUN echo "APT_REFRESH=${APT_REFRESH}" \
	&& sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
	&& apt-get update && apt-get install -y --no-install-recommends \
	bison \
	build-essential \
	dpkg-dev \
	flex \
	glslang-tools \
	libdrm-dev \
	libelf-dev \
	libexpat1-dev \
	libglvnd-dev \
	libva-dev \
	libx11-dev \
	libx11-xcb-dev \
	libxcb-dri3-dev \
	libxcb-glx0-dev \
	libxcb-present-dev \
	libxcb-randr0-dev \
	libxcb-shm0-dev \
	libxcb-sync-dev \
	libxcb-xfixes0-dev \
	libxext-dev \
	libxfixes-dev \
	libxrandr-dev \
	libxshmfence-dev \
	libxxf86vm-dev \
	libzstd-dev \
	meson \
	pkg-config \
	python3-mako \
	python3-packaging \
	python3-yaml \
	zlib1g-dev \
	&& apt-get source mesa \
	&& rm -rf /var/lib/apt/lists/*
RUN cd mesa-*/ \
	&& meson setup out --prefix=/usr --libdir="lib/$(dpkg-architecture -qDEB_HOST_MULTIARCH)" \
		-Dbuildtype=release -Dplatforms=x11 -Dglvnd=enabled -Dglx=dri -Degl=enabled -Dgbm=enabled \
		-Dgles1=disabled -Dgles2=enabled -Dvulkan-drivers= -Dgallium-drivers=softpipe,radeonsi \
		-Dllvm=disabled -Damd-use-llvm=false -Dgallium-va=enabled -Dvideo-codecs=all \
		-Dlibunwind=disabled -Dlmsensors=disabled -Dvalgrind=disabled \
	&& ninja -C out && DESTDIR=/out meson install -C out --strip \
	&& rm -rf /out/usr/include /out/usr/lib/*/pkgconfig
RUN cd mesa-*/ && version="$(dpkg-parsechangelog -S Version)" && mkdir -p debian /out/DEBIAN \
	&& stands_for='libegl-mesa0 libgbm1 libgl1-mesa-dri libglx-mesa0 mesa-libgallium mesa-va-drivers' \
	&& depends="$(dpkg-shlibdeps -O --ignore-missing-info -xmesa-libgallium -xlibgbm1 $(find /out -name '*.so*' -type f -printf '-e%p ') | sed 's/^shlibs:Depends=//')" \
	&& printf '%s\n' \
		'Package: cinephage-mesa' \
		"Version: ${version}" \
		"Architecture: $(dpkg --print-architecture)" \
		'Maintainer: Cinephage' \
		"Depends: ${depends}" \
		"Provides: $(for name in $stands_for; do printf '%s (= %s), ' "$name" "$version"; done | sed 's/, $//')" \
		"Conflicts: $(echo $stands_for | sed 's/ /, /g')" \
		'Description: Mesa without LLVM' > /out/DEBIAN/control \
	&& mkdir -p /out/usr/share/doc/cinephage-mesa && cp debian/copyright /out/usr/share/doc/cinephage-mesa/ \
	&& cat /out/DEBIAN/control && dpkg-deb --root-owner-group --build /out /cinephage-mesa.deb

# ==========================================
# Node Stage
# ==========================================
# The node binary without its symbol table, 20 MB lighter; the official image
# would keep the original in a lower layer.
FROM node:26-trixie-slim AS node-bin
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
	&& strip /usr/local/bin/node && node -e 0

# ==========================================
# Runtime Stage
# ==========================================
FROM debian:trixie-slim AS runner
WORKDIR /app

# Changes once a week in CI (docker-build.yml), so the package layer below is
# cached between builds but still picks up Debian security updates.
# GTK is only there for the captcha browser, which never shows the Adwaita icons.
# It wants a D-Bus package: without dbus-x11, apt picks one that brings systemd.
ARG APT_REFRESH=
RUN --mount=type=bind,from=mesa,source=/cinephage-mesa.deb,target=/tmp/cinephage-mesa.deb \
	echo "APT_REFRESH=${APT_REFRESH}" \
	&& sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
	&& apt-get update && apt-get install -y --no-install-recommends \
	libass9 \
	libatomic1 \
	libdav1d7 \
	libdrm2 \
	libssl3t64 \
	libstdc++6 \
	libva-drm2 \
	libva2 \
	libx264-164 \
	libxml2 \
	libzimg2 \
	libzvbi0t64 \
	/tmp/cinephage-mesa.deb \
	$([ "$(dpkg --print-architecture)" = amd64 ] && echo intel-media-va-driver-non-free libvpl2 libmfx-gen1.2) \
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
	dbus-x11 \
	xvfb \
	curl \
	ca-certificates \
	&& rm -rf /var/lib/apt/lists/* /usr/share/icons/Adwaita \
	&& ! dpkg-query -W 'libllvm*' 2>/dev/null

# The links keep an FFPROBE_PATH or FFMPEG_PATH set to Debian's location working.
# The last line fails the build, not a film, if a library is missing.
COPY --from=node-bin /usr/local/bin/node /usr/local/bin/node
COPY --from=ffmpeg /out/usr/local/ /usr/local/
RUN ln -s /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/bin/ \
	&& ldconfig && node -e 0 && ffmpeg -version > /dev/null && ffprobe -version > /dev/null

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
# How this copy was installed, for the anonymous count of installs.
ENV CINEPHAGE_INSTALL=docker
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

# NVIDIA's container runtime leaves out the video libraries unless they are asked for.
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,video

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=2048" \
    HOST=0.0.0.0 \
    PORT=3000 \
    BODY_SIZE_LIMIT=10M \
    FFPROBE_PATH=/usr/local/bin/ffprobe \
    DATA_DIR=/config/data \
    INDEXER_DEFINITIONS_PATH=/config/data/indexers/definitions \
    EXTERNAL_LISTS_PRESETS_PATH=/config/data/external-lists/presets

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=10m --retries=3 \
  CMD node -e "const port=process.env.PORT||3000;fetch('http://127.0.0.1:'+port+(process.env.CINEPHAGE_BASE_PATH||'').replace(/\/+$/,'')+'/api/health',{signal:AbortSignal.timeout(9000)}).then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/cinephage-entrypoint"]
CMD ["node", "server.js"]
