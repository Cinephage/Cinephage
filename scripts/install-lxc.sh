#!/usr/bin/env bash
#
# Installs and updates Cinephage, and the programs chosen with it, without
# Docker: inside the Debian container that install.sh creates on a Proxmox
# server. install.sh runs it once per step, to show where it is:
#
#   install-lxc.sh system | programs | build | start [Plex claim code]
#
# It can stop anywhere and be run again: each step skips what is already done.
# The folders are those of the Docker install: /config/<program> and /data.

set -euo pipefail

SOURCES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP=/opt/cinephage
CONFIG=/config
UNITS=/etc/systemd/system

export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8

# The answers, then everything else once it was generated.
# shellcheck disable=SC1091
load_settings() {
	set -a
	if [ -f "$CONFIG/.env" ]; then . "$CONFIG/.env"; else . "$CONFIG/answers.env"; fi
	set +a
}

add_repository() { # <name> <address of its key> <address, suite and components>
	local key="/etc/apt/keyrings/$1.asc"
	mkdir -p /etc/apt/keyrings
	if [ ! -s "$key" ]; then
		curl -fsSL --retry 3 "$2" -o "$key.new"
		mv "$key.new" "$key"
	fi
	echo "deb [signed-by=$key] $3" >"/etc/apt/sources.list.d/$1.list"
}
apt_install() { apt-get install -y -q --no-install-recommends "$@"; }

# ---- system ------------------------------------------------------------------

install_system() {
	# The packages start their programs by themselves, with settings of their own.
	printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d
	chmod +x /usr/sbin/policy-rc.d

	# After a power cut, dpkg refuses everything until its last packages are finished.
	dpkg --configure -a || true
	apt-get update -q
	apt-get install -y -q --fix-broken
	apt_install ca-certificates curl gnupg
	# unrar and the driver of recent Intel graphics cards are not in "main".
	echo 'deb http://deb.debian.org/debian trixie contrib non-free' >/etc/apt/sources.list.d/cinephage-debian.list
	add_repository nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key \
		'https://deb.nodesource.com/node_26.x nodistro main'
	apt-get update -q
	apt-get upgrade -y -q

	# The same tools as in the Docker image, and what npm needs to build.
	local packages=(
		nodejs g++ make python3 ffmpeg mesa-va-drivers xvfb libgtk-3-0t64 libx11-xcb1 libasound2t64
		tesseract-ocr tesseract-ocr-eng tesseract-ocr-fra tesseract-ocr-deu tesseract-ocr-spa tesseract-ocr-rus
	)
	[ "$(dpkg --print-architecture)" != amd64 ] || packages+=(intel-media-va-driver-non-free)
	apt_install "${packages[@]}"
	install_alass

	# The programs and the owner of the media folder are the same person.
	if [ "$PUID" != 0 ] && ! id cinephage >/dev/null 2>&1; then
		groupadd --non-unique --gid "$PGID" cinephage
		useradd --non-unique --uid "$PUID" --gid "$PGID" --home-dir "$CONFIG" --no-create-home \
			--shell /usr/sbin/nologin cinephage
	fi
	# Root of the container only owns /data when nobody else prepared it: a new
	# virtual disk, or the place where separate folders are mounted.
	[ "$(stat -c %u /data 2>/dev/null || echo 0)" != 0 ] || install -d -o "$PUID" -g "$PGID" /data
	as_user mkdir -p /data/downloads
}

as_user() { setpriv --reuid "$PUID" --regid "$PGID" --clear-groups "$@"; }

# As in the Dockerfile: pinned, because it runs on the files of the library.
install_alass() {
	local file=/usr/local/bin/alass-cli
	[ "$(dpkg --print-architecture)" = amd64 ] && [ ! -x "$file" ] || return 0
	curl -fsSL --retry 3 https://github.com/kaegi/alass/releases/download/v2.0.0/alass-linux64 -o "$file.new"
	echo "7bd0b9ae7e035d3ba940eacffb21243614df36231d47f21f0b4ce42001ab7fcd  $file.new" | sha256sum -c - >/dev/null
	chmod +x "$file.new"
	mv "$file.new" "$file"
}

# ---- programs ----------------------------------------------------------------

# github_package <package> <owner/repository> <pattern of the file>: for programs
# without a repository of packages. Nothing to do when it is up to date.
github_package() {
	local latest="https://api.github.com/repos/$2/releases/latest" release version file
	release="$(curl -fsSL --retry 3 "$latest")"
	version="$(sed -n 's/^ *"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' <<<"$release")"
	[ "$(dpkg-query -W -f '${Version}' "$1" 2>/dev/null)" != "$version" ] || return 0
	file="$(mktemp --suffix=.deb)"
	curl -fsSL --retry 3 -o "$file" \
		"$(grep -oE "https://[^\"]*/$3" <<<"$release" | head -n 1)"
	chmod 644 "$file"
	apt_install "$file"
	rm -f "$file"
}

install_programs() {
	local arch
	arch="$(dpkg --print-architecture)"
	case "$STACK_CLIENT" in
		qbittorrent) apt_install qbittorrent-nox ;;
		transmission) apt_install transmission-daemon ;;
		deluge) apt_install deluged deluge-web ;;
		sabnzbd) apt_install sabnzbdplus par2 unrar 7zip ;;
		nzbget)
			apt_install unrar 7zip
			github_package nzbget nzbgetcom/nzbget "nzbget-[0-9.]*-$arch\.deb"
			;;
	esac
	case "$STACK_SERVER" in
		jellyfin)
			add_repository jellyfin https://repo.jellyfin.org/jellyfin_team.gpg.key \
				'https://repo.jellyfin.org/debian trixie main'
			apt-get update -q
			apt_install jellyfin
			;;
		plex)
			add_repository plex https://downloads.plex.tv/plex-keys/PlexSign.v2.key \
				'https://repo.plex.tv/deb/ public main'
			apt-get update -q
			apt_install plexmediaserver
			;;
		emby) github_package emby-server MediaBrowser/Emby.Releases "emby-server-deb_[0-9.]*_$arch\.deb" ;;
	esac
}

# ---- build -------------------------------------------------------------------

# Builds beside the running version, which stays in place if anything fails.
build_cinephage() {
	[ "$SOURCES" != "$APP" ] || return 0
	cd "$SOURCES"
	npm ci
	# The build only checks that there is a secret; it does not keep it.
	BETTER_AUTH_SECRET=build-placeholder-not-used-at-runtime VITE_SSR_BUILD=1 \
		NODE_OPTIONS=--max-old-space-size=3072 npx vite build
	npm prune --omit=dev
	touch .built
}

# ---- start -------------------------------------------------------------------

unit() { # <name> <what it runs> [more lines of the service]
	cat >"$UNITS/$1.service" <<-UNIT
		# Written by the Cinephage installer, and again at each update.
		[Unit]
		Description=$1
		After=network-online.target
		Wants=network-online.target

		[Service]
		User=$PUID
		Group=$PGID
		UMask=0002
		Environment=TZ=$TZ
		Environment=HOME=$CONFIG/$1
		${3:-}
		ExecStart=$2
		Restart=on-failure
		RestartSec=5

		[Install]
		WantedBy=multi-user.target
	UNIT
}

# The service of Plex does more than starting it: only who and where changes.
adapt_plex() { # <folder>
	mkdir -p "$UNITS/plexmediaserver.service.d"
	cat >"$UNITS/plexmediaserver.service.d/cinephage.conf" <<-UNIT
		[Service]
		User=$PUID
		Group=$PGID
		UMask=0002
		Environment="PLEX_MEDIA_SERVER_APPLICATION_SUPPORT_DIR=$1/Library/Application Support"
	UNIT
}

# The login and the folders of NZBGet are lines of its own long settings file.
configure_nzbget() {
	local file="$CONFIG/nzbget/nzbget.conf" name
	[ ! -f "$file" ] || return 0
	mkdir -p "$CONFIG/nzbget"
	cp /usr/share/nzbget/nzbget.conf "$file"
	local values=(
		"MainDir=$CONFIG/nzbget" "DestDir=/data/downloads/completed" "InterDir=/data/downloads/intermediate"
		"ControlIP=0.0.0.0" "ControlPort=$CLIENT_PORT"
		"ControlUsername=$STACK_USERNAME" "ControlPassword=$STACK_PASSWORD"
	)
	for name in "${values[@]}"; do
		sed -i "s|^#\{0,1\}${name%%=*}=.*|$name|" "$file"
	done
	chmod 600 "$file"
}

SERVICES=(cinephage)
write_units() {
	unit cinephage '/usr/bin/node server.js' "WorkingDirectory=$APP
EnvironmentFile=$CONFIG/.env
EnvironmentFile=-$APP/version.env
Environment=NODE_ENV=production HOST=0.0.0.0 PORT=$CINEPHAGE_PORT BODY_SIZE_LIMIT=10M
Environment=NODE_OPTIONS=--max-old-space-size=2048
Environment=CINEPHAGE_INSTALL=proxmox
Environment=DATA_DIR=$CONFIG/cinephage/data TMPDIR=$CONFIG/cinephage/cache/tmp
Environment=FFPROBE_PATH=/usr/bin/ffprobe ALASS_PATH=/usr/local/bin/alass-cli
Environment=CAPTCHA_ADDON_PATH=$APP/src/lib/server/captcha/browser/addon
Environment=INDEXER_DEFINITIONS_PATH=$APP/data/indexers/definitions
Environment=INDEXER_CUSTOM_DEFINITIONS_PATH=$CONFIG/cinephage/data/indexers/definitions/custom
Environment=EXTERNAL_LISTS_PRESETS_PATH=$APP/data/external-lists/presets
Environment=EXTERNAL_LISTS_CUSTOM_PRESETS_PATH=$CONFIG/cinephage/data/external-lists/presets/custom
NoNewPrivileges=true"
	sed -i 's/^Description=cinephage$/Description=Cinephage/' "$UNITS/cinephage.service"

	local home="$CONFIG/$STACK_CLIENT"
	case "$STACK_CLIENT" in
		qbittorrent)
			unit qbittorrent /usr/bin/qbittorrent-nox \
				"Environment=XDG_CONFIG_HOME=$home XDG_DATA_HOME=$home XDG_CACHE_HOME=$home"
			SERVICES+=(qbittorrent)
			;;
		transmission)
			unit transmission "/usr/bin/transmission-daemon --foreground --config-dir $home"
			SERVICES+=(transmission)
			;;
		deluge)
			unit deluged "/usr/bin/deluged --do-not-daemonize --config $home" "Environment=HOME=$home"
			unit deluge-web "/usr/bin/deluge-web --do-not-daemonize --config $home" "Environment=HOME=$home"
			SERVICES+=(deluged deluge-web)
			;;
		sabnzbd)
			unit sabnzbd "/usr/bin/sabnzbdplus --browser 0 --config-file $home/sabnzbd.ini"
			SERVICES+=(sabnzbd)
			;;
		nzbget)
			configure_nzbget
			unit nzbget "/usr/bin/nzbget --server --configfile $home/nzbget.conf --option OutputMode=log"
			SERVICES+=(nzbget)
			;;
	esac

	home="$CONFIG/$STACK_SERVER"
	case "$STACK_SERVER" in
		jellyfin)
			unit jellyfin "/usr/bin/jellyfin --datadir $home/data --configdir $home --cachedir $home/cache \
--logdir $home/log --webdir /usr/share/jellyfin/web --ffmpeg /usr/lib/jellyfin-ffmpeg/ffmpeg"
			SERVICES+=(jellyfin)
			;;
		plex)
			adapt_plex "$home"
			SERVICES+=(plexmediaserver)
			;;
		emby)
			# Its own service reads a file that would put its data back in /var/lib.
			unit emby-server /opt/emby-server/bin/emby-server \
				"Environment=HOME=$home EMBY_DATA=$home
RestartForceExitStatus=3"
			SERVICES+=(emby-server)
			;;
	esac
}

# Puts the new build in place of the old one, only once it is complete.
swap_build() {
	[ "$SOURCES" != "$APP" ] || return 0
	[ -f "$SOURCES/.built" ]
	systemctl stop cinephage 2>/dev/null || true
	rm -rf "$APP.old"
	[ ! -d "$APP" ] || mv "$APP" "$APP.old"
	mv "$SOURCES" "$APP"
	rm -rf "$APP.old"
	cd "$APP"
}

# Links a new Plex server to the account of its owner.
claim_plex() {
	local address=http://127.0.0.1:32400 tries=0
	until curl -fsS --max-time 5 "$address/identity" >/dev/null 2>&1; do
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || return 0
		sleep 1
	done
	curl -fsS --max-time 30 -X POST --get --data-urlencode "token=$1" "$address/myplex/claim" >/dev/null ||
		echo "Plex refused the code" >&2
}

start_programs() {
	swap_build
	if [ ! -f "$CONFIG/.env" ]; then
		node "$APP/scripts/install-stack.js" generate --native --client "$STACK_CLIENT" \
			--server "$STACK_SERVER" --timezone "$TZ" --puid "$PUID" --pgid "$PGID"
		rm -f "$CONFIG/answers.env"
		load_settings
	fi
	STACK_NATIVE=1 node "$APP/scripts/install-stack.js" seed

	local folder
	write_units
	for folder in cinephage/data/indexers/definitions/custom cinephage/data/external-lists/presets/custom \
		cinephage/cache/tmp "$STACK_CLIENT" "$STACK_SERVER"; do
		[ "$folder" = none ] || mkdir -p "$CONFIG/$folder"
	done
	for folder in cinephage "$STACK_CLIENT" "$STACK_SERVER"; do
		[ "$folder" != none ] || continue
		# Later, everything in it is made by the program itself.
		[ -f "$CONFIG/$folder/.ready" ] || chown -R "$PUID:$PGID" "$CONFIG/$folder"
		chmod 700 "$CONFIG/$folder"
		touch "$CONFIG/$folder/.ready"
	done

	rm -f /usr/sbin/policy-rc.d
	systemctl daemon-reload
	# Only ours run: these packages also bring a service of their own.
	systemctl disable --now transmission-daemon sabnzbdplus >/dev/null 2>&1 || true
	systemctl enable --quiet "${SERVICES[@]}"
	systemctl restart "${SERVICES[@]}"
	check_programs
	[ -z "${1:-}" ] || claim_plex "$1"
}

# A program that cannot start stops within seconds, some without calling it an error.
check_programs() {
	local name failed=0
	sleep 5
	for name in "${SERVICES[@]}"; do
		systemctl is-active --quiet "$name" && continue
		echo "$name does not start:"
		journalctl --unit "$name" --lines 8 --no-pager --output cat
		failed=1
	done
	return "$failed"
}

# A step goes on after Ctrl+C in install.sh; the next run waits for its end.
exec 9>/run/cinephage-install.lock
flock 9

load_settings
case "${1:-}" in
	system) install_system ;;
	programs) install_programs ;;
	build) build_cinephage ;;
	start) start_programs "${2:-}" ;;
	*)
		echo "Usage: install-lxc.sh system|programs|build|start" >&2
		exit 1
		;;
esac
