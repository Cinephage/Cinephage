<p align="center">
  <img src="screenshots/banner.webp" alt="Cinephage - your whole media stack. One self-hosted app." width="100%">
</p>

<p align="center">
  <a href="https://github.com/Cinephage/Cinephage/releases"><img src="https://img.shields.io/github/v/release/Cinephage/Cinephage?style=flat-square&labelColor=334155&color=0ea5e9" alt="Latest release"></a>&nbsp;
  <a href="https://github.com/Cinephage/Cinephage/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Cinephage/Cinephage/ci.yml?branch=dev&style=flat-square&labelColor=334155" alt="CI status"></a>&nbsp;
  <a href="https://github.com/Cinephage/Cinephage/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-0ea5e9?style=flat-square&labelColor=334155" alt="GPL-3.0 license"></a>&nbsp;
  <a href="https://discord.gg/scGCBTSWEt"><img src="https://img.shields.io/discord/1449917989561303165?style=flat-square&labelColor=334155&color=5865F2&logo=discord&logoColor=white" alt="Discord"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#community">Community</a>
</p>

## What it replaces

The usual setup is five apps that each own a slice of the same problem, wired together by hand. Cinephage does all of it in one app, with one database and one interface:

- **Radarr and Sonarr** - movies and TV: monitoring, quality profiles, cutoff searches, calendar, plus their API endpoints
- **Prowlarr** - indexer management on Cardigann definitions, with a bundled browser for Cloudflare challenges
- **Bazarr** - subtitles from 13 providers
- **Lidarr** - artists, album completeness, missing-album search
- **Overseerr and Jellyseerr** - discovery and a household request queue
- **Live TV add-ons** - IPTV, channel lineups, EPG, M3U/XMLTV export, HDHomeRun emulation for Plex

If those apps already work for you, keep them. Cinephage is for the setup where keeping them in agreement is the part that costs you weekends.

## Quick start

Three questions, one command. It offers to install Docker if it is missing (on macOS it gives you the link), then installs Cinephage and, if you want them, a download client (qBittorrent, Transmission, Deluge, SABnzbd or NZBGet) and a media server (Jellyfin, Plex or Emby), already connected to each other. The setup continues in your browser.

**Windows** - open PowerShell and paste:

```powershell
irm https://raw.githubusercontent.com/Cinephage/Cinephage/main/install.ps1 | iex
```

**Linux and macOS** - open a terminal and paste:

```bash
curl -fsSL https://raw.githubusercontent.com/Cinephage/Cinephage/main/install.sh | bash
```

It speaks English, French, German, Spanish and Russian. Everything it writes is in the `Cinephage` folder of your user folder (`cinephage` on Linux and macOS).

- **One folder or several** - one main folder for everything is best: a download takes its space once, even while it is seeding. Movies, series, music and downloads can also be in separate folders, for example on several disks; each download is then copied, and takes twice the space for as long as it is kept.
- **Run it again** - the same command updates everything, keeps your settings, and finishes an install that was interrupted. If you deleted the install folder, it offers to bring back your accounts and settings where they are still there.

**Proxmox** - paste the Linux command in the shell of the server, as root. Everything goes in an LXC container of its own, without Docker: Cinephage is built there from its sources, which takes a few minutes.

**Unraid** and **Synology** - use Community Applications or Container Manager instead: [Unraid](https://docs.cinephage.net/getting-started/installation/unraid), [Synology](https://docs.cinephage.net/getting-started/installation/synology).

### With your own Docker Compose

One container, one SQLite database, one port: `3000`.

```bash
mkdir cinephage && cd cinephage
curl -fsSLO https://raw.githubusercontent.com/Cinephage/Cinephage/main/docker-compose.yaml
curl -fsSLO https://raw.githubusercontent.com/Cinephage/Cinephage/main/.env.example
cp .env.example .env
```

Set `BETTER_AUTH_SECRET` in `.env` (`openssl rand -base64 32`), point the volume mounts at your media and downloads, then:

```bash
docker compose up -d
```

Open `http://localhost:3000` and follow the setup wizard.

- **Image tags** - `latest` is the newest stable release; use `X.Y.Z` / `X.Y` / `X` to pin a version. `dev` and `dev-YYYYMMDD-RUN` are previews from the `dev` branch. Images are built for `amd64` and `arm64`.
- **Data** - `./config` holds the database and generated files; logs go to container stdout. Never mount `/app`.
- **Behind a proxy** - set `BETTER_AUTH_URL` and `ORIGIN` to the public URL, or the External URL under **Settings → Instance → General**.

Bare metal, systemd and the full environment reference are in the docs: [Docker](https://docs.cinephage.net/getting-started/installation/docker), [Bare metal](https://docs.cinephage.net/getting-started/installation/bare-metal), [Environment variables](https://docs.cinephage.net/reference/environment-variables/).

## What you need

- **A TMDB API key** - free from [themoviedb.org](https://www.themoviedb.org/settings/api), and required before the setup wizard will finish. Music metadata also uses MusicBrainz.
- **A source of media** - either Cinephage Streaming or a stack of your own.

Cinephage Streaming is a hosted service (closed source) at `api.cinephage.net`. Register the install from Settings with an email address and playback works with nothing to configure. Bring your own indexers and download clients instead and the streaming layer stays out of the way.

## Features

### Movies and TV

- Monitor movies and series, grab automatically or by hand, and import from your download folders
- Quality profiles and scoring decide what counts as an upgrade; cutoff searches fill the gaps
- A release calendar for upcoming movies and episodes, plus Radarr and Sonarr-compatible API endpoints

### Music

- Artist-first library on MusicBrainz: artists, release groups and tracks, with album completeness badges
- Add an artist, a discography or a single album; a lossless-first ladder covers lossless, lossy and streaming
- Album grabs search your indexers plus Soulseek when slskd is configured

### Streaming without downloading

- `.strm` files let Jellyfin, Emby and Kodi play a source directly - no disk space, no waiting
- NZB playback starts while segments are still arriving, seekable and backed by a segment cache
- HLS sources go through a session proxy, so the player sees an ordinary stream

### Indexers and download clients

- Multi-indexer search with de-duplication on Cardigann-compatible definitions
- A bundled browser for Cloudflare challenges - no FlareSolverr container
- qBittorrent, Transmission, Deluge, rTorrent, aria2, SABnzbd, NZBGet and slskd
- Debrid imports from Real-Debrid, TorBox, Debrid-Link, AllDebrid and Premiumize

### Subtitles

- Automatic search and download across 13 providers, including OpenSubtitles, SubDL, Subf2m and Addic7ed
- Per-item languages or one shared language profile; embedded tracks found during library scans

### Live TV

- IPTV portals and playlists, a numbered channel lineup with categories and logos, and EPG matched to it
- Export M3U and XMLTV, or let Plex find Cinephage as a tuner through HDHomeRun emulation
- Record from the guide: one programme, or every airing of a show, without recording an episode twice

### Discover, requests and smart lists

- Catalogue search with genre, year, rating, language and watch-provider filters
- Household requests land in a queue you approve
- Smart lists build themselves from TMDB filters and can add straight to the library

### Quality scoring

- Custom formats and scoring profiles over codec, resolution, HDR, audio and release group
- Dictionarry-derived defaults, quality presets and naming rules

## Screenshots

<p align="center">
  <img src="screenshots/dashboard.webp" alt="Dashboard with the latest addition, what needs attention, downloads, library totals, recently added movies and upcoming releases" width="100%">
  <br>
  <sub><b>Dashboard</b> - what needs attention, downloads, library totals and upcoming releases</sub>
</p>

<p align="center">
  <img src="screenshots/discover.webp" alt="Discover with rows of posters for films in theaters and trending titles" width="100%">
  <br>
  <sub><b>Discover</b> - catalogue search with filters and smart lists</sub>
</p>

<p align="center">
  <img src="screenshots/movie-detail.webp" alt="Movie detail page with monitoring status, quality, cast and where to watch" width="100%">
  <br>
  <sub><b>Movie details</b> - monitoring, quality, cast, availability and files in one place</sub>
</p>

<p align="center">
  <img src="screenshots/music.webp" alt="Music library with album artwork and monitored status" width="100%">
  <br>
  <sub><b>Music</b> - artist and album library built on MusicBrainz</sub>
</p>

## What it is not

- **Not a media server.** The player you already run stays the player: Jellyfin, Emby, Plex or Kodi.
- **Not a source.** Cinephage hosts nothing. Every file and stream comes from something you configure.
- **Not a downloader.** It drives yours and imports the result.

## Documentation

**[docs.cinephage.net](https://docs.cinephage.net/)** covers indexers, download clients, scoring, arr compatibility, the captcha solver, backups and migrations.

## Community

- **[Discord](https://discord.gg/scGCBTSWEt)** - chat and support
- **[GitHub Issues](https://github.com/Cinephage/Cinephage/issues)** - bugs and feature requests
- **[Contributing](CONTRIBUTING.md)** - development guidelines
- **[Security policy](SECURITY.md)** - how to report a vulnerability

## Acknowledgments

Cinephage draws on [Radarr](https://github.com/Radarr/Radarr), [Sonarr](https://github.com/Sonarr/Sonarr), [Prowlarr](https://github.com/Prowlarr/Prowlarr) and [Bazarr](https://github.com/morpheus65535/bazarr) for the shape of its domain, and [Overseerr](https://github.com/sct/overseerr) for interface patterns. Scoring data from [Dictionarry](https://github.com/Dictionarry-Hub/database), metadata from [TMDB](https://www.themoviedb.org/), music metadata from MusicBrainz. Full attribution in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

The name: _cine_ for motion pictures, _phage_ for devour.

## Contributors

Thanks to everyone who has contributed.

<p align="center">
  <a href="https://github.com/Cinephage/Cinephage/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=Cinephage/Cinephage&max=100&columns=10" alt="Contributors" />
  </a>
</p>

## AI Disclosure

This project was built with AI assistance. As a solo developer learning as I go, AI helps bridge the gap between ambition and experience. We believe in being upfront about how this is built.

## Legal Notice

Cinephage is a media management tool. It does not host, store, or distribute any media content. All content comes from external sources you configure. Live TV/IPTV functionality depends entirely on third-party services.

## License

Cinephage is free software under the [GNU General Public License v3.0](LICENSE) or later. Copyright (C) 2025-2026 Cinephage Contributors. Distributed without warranty, without even the implied warranty of merchantability or fitness for a particular purpose.
