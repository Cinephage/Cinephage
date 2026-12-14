<p align="center">
  <img src="CinephageLogo.png" alt="Cinephage" width="200">
</p>

<h1 align="center">Cinephage</h1>

<p align="center">
  <strong>Movies, TV, music, and live TV in one self-hosted app.</strong><br>
  <sub>Node.js 22+ · Svelte 5 · SQLite · TypeScript</sub>
</p>

<p align="center">
  <a href="https://github.com/Cinephage/Cinephage/releases"><img src="https://img.shields.io/github/v/release/Cinephage/Cinephage?style=flat-square" alt="GitHub Release"></a>
  <a href="https://github.com/Cinephage/Cinephage/actions"><img src="https://github.com/Cinephage/Cinephage/workflows/CI/badge.svg?style=flat-square" alt="CI Status"></a>
  <a href="https://github.com/Cinephage/Cinephage/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square" alt="License"></a>
  <a href="https://discord.gg/scGCBTSWEt"><img src="https://img.shields.io/discord/1449917989561303165?color=5865F2&logo=discord&logoColor=white&style=flat-square" alt="Discord"></a>
</p>

<p align="center">
  <em>Cinephage</em> - from Greek-derived <em>cine</em> (motion pictures) and <em>phage</em> (to devour). A devourer of media.
</p>

<p align="center">
  <a href="#what-is-cinephage">What is Cinephage</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#documentation">Documentation</a> •
  <a href="#community">Community</a>
</p>

---

<p align="center">
  <img src="screenshots/dashboard.png" alt="Dashboard with library totals, quick actions, recently added movies and TV shows" width="900">
</p>

<table>
  <tr>
    <td><img src="screenshots/discover.png" alt="Discover page with poster grid across movies, TV shows, and music" width="400"></td>
    <td><img src="screenshots/movie-detail.png" alt="Movie detail page showing monitoring status, quality, cast, and where to watch" width="400"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="screenshots/music.png" alt="Music library artist grid with monitored artists and album completeness" width="700"></td>
  </tr>
</table>

---

## What is Cinephage?

Cinephage is a single app for your whole media setup. Instead of running multiple services that don't talk to each other, you get one tool that handles movies, TV shows, music, and live TV.

- **Movies and TV** - libraries with monitoring, calendar, quality profiles, and automatic grabbing/importing.
- **Music** - artist and album libraries with monitoring and missing-album search.
- **Live TV** - channel lineups, EPG, and exports for players and servers.
- **Discover and requests** - searchable catalogues for movies, TV, and music, plus a request queue for household members.
- **Smart lists** - dynamic lists built from filters, presets, and watch providers that keep themselves up to date.

One database, one interface, one configuration for indexers, download clients, and preferences.

---

## What it replaces

The usual stack for this is several separate apps. Cinephage covers that ground in one codebase:

- **Radarr and Sonarr** - movie and TV management, including their API surface for existing tools
- **Lidarr-style music management** - monitored artists, album completeness, and missing-item searches
- **Prowlarr** - indexer management with Cardigann-compatible definitions
- **Bazarr** - subtitle management across multiple providers
- **Seerr/Overseerr-style requests** - discovery and a shared request queue
- **Live TV tooling** - portal accounts, channel curation, EPG, M3U/XMLTV export, and HDHomeRun emulation for Plex

If you already run the separate apps and they work for you, there is no reason to switch. Cinephage exists for setups where keeping them in sync is the painful part.

---

## Features

### Movies, TV, and music libraries

Monitor what you want, grab automatically or by hand, and import from your download folders. Quality profiles and custom scoring decide what counts as an upgrade, with cutoff searches for anything still below standard. A calendar shows upcoming episodes and releases, but it stays empty until series and episodes are monitored.

### Stream without downloading

Create `.strm` files that point at online sources and play them in Jellyfin, Emby, or Kodi. No disk space and no waiting on a full download. Usenet streaming plays NZBs directly with a seekable stream and segment caching, so playback can start before the whole file has arrived.

### Indexers and download clients

Multi-indexer search with deduplication, Cardigann-compatible tracker definitions, and a built-in browser for Cloudflare challenges - no separate FlareSolverr container to run. Download clients include qBittorrent, Transmission, Deluge, rTorrent, aria2, SABnzbd, NZBGet, debrid services, and slskd for Soulseek.

### Subtitles

Automatic subtitle search and download across providers including OpenSubtitles, SubDL, Addic7ed, and others. Per-item subtitle language choices sit alongside a shared language profile for audio and quality policy, and subtitles already embedded in files are detected during the scan.

### Live TV

Connect IPTV portals and playlists, curate a numbered channel lineup with categories and logos, and match EPG data to it. Export the lineup as M3U/XMLTV, or serve it to Plex through the built-in HDHomeRun emulation with shared guide and DVR scheduling.


### Discover, requests, and smart lists

Search the full catalogue, filter by genre, year, rating, language, and watch provider, and check where something is streaming before you grab it. Household members can request titles into a queue you approve or decline. Smart lists populate themselves from TMDB filters, with live previews and optional automatic adding to your library.

### Quality scoring

Custom formats and scoring profiles weight codec, resolution, HDR, audio, release group, and more, so grabs prefer the copies you actually want instead of the first hit. Naming and quality presets are included, and the defaults follow the usual TRaSH Guides conventions.

---

## Requirements

- **TMDB API key** (required) - free at [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api). Set it in the setup wizard or under Settings. Music metadata also uses MusicBrainz.
- **Cinephage Streaming** - a hosted streaming service (closed source) that the app talks to out of the box, so playback works with no download client and no source of your own to configure. Or bring your own: qBittorrent, SABnzbd, NZBGet, a debrid service, or usenet.

---

## Quick Start

Cinephage runs on port 3000 by default.

### Docker (recommended)

1. Download [`docker-compose.yaml`](docker-compose.yaml) and [`.env.example`](.env.example) into a directory:

```bash
mkdir cinephage && cd cinephage
curl -O https://raw.githubusercontent.com/Cinephage/Cinephage/main/docker-compose.yaml
curl -O https://raw.githubusercontent.com/Cinephage/Cinephage/main/.env.example
cp .env.example .env
```

2. Edit `.env` - at minimum set `BETTER_AUTH_SECRET` (generate one with `openssl rand -base64 32`).

3. Update the volume mounts in `docker-compose.yaml` to point at your media and download directories.

4. Start it:

```bash
docker compose up -d
```

Open http://localhost:3000 and follow the setup wizard.

**Image tags:** `latest` (stable) · `X.Y.Z` / `X.Y` / `X` (stable semver) · `dev` and `dev-YYYYMMDD-RUN` (preview builds from the `dev` branch)

> **Note:** Persistent data lives in `./config` (created automatically). Logs go to container stdout/stderr. Never mount `/app` - it contains application code.

If you later access Cinephage through a hostname or reverse proxy, update `BETTER_AUTH_URL` in `.env` to that public URL. You can also set the External URL in the UI under **Settings > System**.

### Bare metal

**Prerequisites:** Node.js 22+ · npm · git · ffmpeg (optional, for media info)

```bash
git clone https://github.com/Cinephage/Cinephage.git
cd Cinephage
npm ci
npm run build
cp .env.example .env
```

Edit `.env` - set at minimum:

```
BETTER_AUTH_SECRET=<your-secret>
ORIGIN=http://localhost:3000
BETTER_AUTH_URL=http://localhost:3000
```

Then start:

```bash
npm start
```

Data is stored in `./data` by default (no `/config` mount needed on bare metal).

#### Running as a systemd service

Create `/etc/systemd/system/cinephage.service`:

```ini
[Unit]
Description=Cinephage Media Manager
After=network.target

[Service]
Type=simple
User=cinephage
WorkingDirectory=/opt/Cinephage
EnvironmentFile=/opt/Cinephage/.env
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd -r -s /bin/false cinephage
sudo chown -R cinephage:cinephage /opt/Cinephage
sudo systemctl daemon-reload
sudo systemctl enable --now cinephage
```

Adjust `User`, `WorkingDirectory`, and the node binary path to match your setup.

### Configuration

All environment variables are documented in [`.env.example`](.env.example). Key ones:

| Variable           | Required    | Description                                   |
| ------------------ | ----------- | --------------------------------------------- |
| BETTER_AUTH_SECRET | Yes         | Session signing and API key encryption        |
| ORIGIN             | Recommended | Trusted origin for CSRF protection            |
| BETTER_AUTH_URL    | Recommended | Base URL for auth callbacks and redirects     |
| TZ                 | No          | Timezone for scheduled tasks (default: `UTC`) |

---

## Documentation

Full documentation is available at **[docs.cinephage.net](https://docs.cinephage.net/)**.

---

## Community

- **[Discord](https://discord.gg/scGCBTSWEt)** - chat and support
- **[GitHub Issues](https://github.com/Cinephage/Cinephage/issues)** - bug reports and feature requests
- **[Contributing](CONTRIBUTING.md)** - development guidelines

---

## Contributors

Thanks to everyone who has contributed to Cinephage!

<a href="https://github.com/Cinephage/Cinephage/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=Cinephage/Cinephage&max=100&columns=10" alt="Contributors" />
</a>

[View all contributors](https://github.com/Cinephage/Cinephage/graphs/contributors)

---

## Acknowledgments

Cinephage draws inspiration from the excellent [Radarr](https://github.com/Radarr/Radarr), [Sonarr](https://github.com/Sonarr/Sonarr), [Prowlarr](https://github.com/Prowlarr/Prowlarr), and [Bazarr](https://github.com/morpheus65535/bazarr) projects, with UI patterns influenced by [Overseerr](https://github.com/sct/overseerr). Quality scoring data comes from [Dictionarry](https://github.com/Dictionarry-Hub/database). Metadata powered by [TMDB](https://www.themoviedb.org/).

See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for complete attribution.

---

## AI Disclosure

This project was built with AI assistance. As a solo developer learning as I go, AI helps bridge the gap between ambition and experience. We believe in being upfront about how this is built.

---

## Legal Notice

Cinephage is a media management tool. It does not host, store, or distribute any media content. All content comes from external sources you configure. Live TV/IPTV functionality depends entirely on third-party services.

---

## License

Cinephage - Self-hosted Media Management
Copyright (C) 2025-2026 Cinephage Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

Full text: [GNU General Public License v3.0](LICENSE)
