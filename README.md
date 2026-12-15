<p align="center">
  <img src="CinephageLogo.png" alt="Cinephage" width="180">
</p>

<h1 align="center">Cinephage</h1>

<p align="center">
  <strong>One app for the media stack you have been keeping in sync by hand.</strong><br>
  <sub>Movies, TV, music and live TV. One database, one indexer list, one set of quality rules.</sub>
</p>

<p align="center">
  <a href="https://github.com/Cinephage/Cinephage/releases"><img src="https://img.shields.io/github/v/release/Cinephage/Cinephage?style=flat-square" alt="GitHub Release"></a>
  <a href="https://github.com/Cinephage/Cinephage/actions"><img src="https://github.com/Cinephage/Cinephage/workflows/CI/badge.svg?style=flat-square" alt="CI Status"></a>
  <a href="https://github.com/Cinephage/Cinephage/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square" alt="License"></a>
  <a href="https://discord.gg/scGCBTSWEt"><img src="https://img.shields.io/discord/1449917989561303165?color=5865F2&logo=discord&logoColor=white&style=flat-square" alt="Discord"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> •
  <a href="#features">Features</a> •
  <a href="https://docs.cinephage.net/">Documentation</a> •
  <a href="#community">Community</a>
</p>

<p align="center">
  <img src="screenshots/dashboard.png" alt="Cinephage dashboard with library totals, quick actions and recently added movies and TV" width="900">
</p>

## What it replaces

The usual setup is five apps that each own a slice of the same problem, wired together by hand.

| The app you run today    | The job Cinephage does instead                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| Radarr and Sonarr        | Movies and TV: monitoring, quality profiles, cutoff searches, calendar, plus their API endpoints |
| Prowlarr                 | Indexer management on Cardigann definitions, with a bundled browser for Cloudflare challenges    |
| Bazarr                   | Subtitles from 13 providers                                                                      |
| Lidarr                   | Artists, album completeness, missing-album search                                                |
| Overseerr and Jellyseerr | Discovery and a household request queue                                                          |
| Live TV add-ons          | IPTV, channel lineups, EPG, M3U/XMLTV export, HDHomeRun emulation for Plex                       |

If those apps already work for you, keep them. Cinephage is for the setup where keeping them in agreement is the part that costs you weekends.

## Quick start

Cinephage listens on port 3000 and keeps everything in one SQLite database under `./config`.

```bash
mkdir cinephage && cd cinephage
curl -O https://raw.githubusercontent.com/Cinephage/Cinephage/main/docker-compose.yaml
curl -O https://raw.githubusercontent.com/Cinephage/Cinephage/main/.env.example
cp .env.example .env
```

Set `BETTER_AUTH_SECRET` in `.env` (`openssl rand -base64 32`), point the volume mounts at your media and downloads, then:

```bash
docker compose up -d
```

Open `http://localhost:3000` and follow the wizard.

- **Image tags** - `latest`, or `X.Y.Z` / `X.Y` / `X` to pin a version. Images build for amd64 and arm64; `dev` and `dev-YYYYMMDD-RUN` are previews from the `dev` branch.
- **Data** - `./config` holds the database and generated files, logs go to container stdout. Never mount `/app`.
- **Behind a proxy** - set `BETTER_AUTH_URL` and `ORIGIN` to the public URL, or the External URL under **Settings → System**.

Bare metal, systemd and the full environment reference live in the docs: [Docker](https://docs.cinephage.net/getting-started/installation/docker), [Bare metal](https://docs.cinephage.net/getting-started/installation/bare-metal) and [Environment variables](https://docs.cinephage.net/reference/environment-variables).

## What you need

- **A TMDB API key.** Free from [themoviedb.org](https://www.themoviedb.org/settings/api), and required before the setup wizard will finish. Music metadata also uses MusicBrainz.
- **A source of media.** Either Cinephage Streaming or a stack of your own.

Cinephage Streaming is a hosted service (closed source) at `api.cinephage.net`. Register the install from Settings with an email address and playback works with nothing to configure. Bring your own indexers and download clients instead and the streaming layer stays out of the way.

## Features

### Movies and TV

Monitor what you want, grab automatically or by hand, import from your download folders. Quality profiles and scoring decide what counts as an upgrade, cutoff searches fill the gaps, and the calendar shows what is coming.

### Streaming without downloading

`.strm` files let Jellyfin, Emby and Kodi play a source directly - no disk space, no waiting. NZB playback starts while segments are still arriving, seekable and backed by a segment cache. HLS sources go through a session proxy, so the player sees an ordinary stream.

### Indexers and download clients

Multi-indexer search with deduplication on Cardigann-compatible definitions, plus a bundled browser for Cloudflare challenges - no FlareSolverr container. Clients: qBittorrent, Transmission, Deluge, rTorrent, aria2, SABnzbd, NZBGet, slskd, and Real-Debrid, TorBox, Debrid-Link, AllDebrid or Premiumize for debrid imports.

### Subtitles

Automatic search and download across 13 providers including OpenSubtitles, SubDL, Subf2m and Addic7ed. Per-item languages, a shared language profile, and embedded tracks found during the library scan.

### Live TV

IPTV portals and playlists, a numbered lineup with categories and logos, EPG matched to it. Export M3U and XMLTV, or let Plex find Cinephage as a tuner through HDHomeRun emulation, guide data and DVR scheduling included.

### Discover, requests and smart lists

Catalogue search with genre, year, rating, language and watch-provider filters. Household requests land in a queue you approve. Smart lists build themselves from TMDB filters and can add straight to the library.

### Quality scoring

Custom formats and scoring profiles over codec, resolution, HDR, audio and release group, with Dictionarry-derived defaults, quality presets and naming rules.

## Screenshots

<p align="center">
  <img src="screenshots/discover.png" alt="Discover page with a poster grid across movies, TV shows and music" width="860">
</p>

<table>
  <tr>
    <td><img src="screenshots/movie-detail.png" alt="Movie detail page showing monitoring status, quality, cast and where to watch" width="420"></td>
    <td><img src="screenshots/music.png" alt="Music library artist grid with monitored artists and album completeness" width="420"></td>
  </tr>
</table>

## What it is not

- **Not a media server.** The player you already run stays the player: Jellyfin, Emby, Plex or Kodi.
- **Not a source.** Cinephage hosts nothing. Every file and stream comes from something you configure.
- **Not a downloader.** It drives yours and imports the result.

## Documentation

**[docs.cinephage.net](https://docs.cinephage.net/)** covers indexers, download clients, scoring, arr-compatibility, the captcha solver, backups and migrations.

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

<a href="https://github.com/Cinephage/Cinephage/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=Cinephage/Cinephage&max=100&columns=10" alt="Contributors" />
</a>

## AI Disclosure

This project was built with AI assistance. As a solo developer learning as I go, AI helps bridge the gap between ambition and experience. We believe in being upfront about how this is built.

## Legal Notice

Cinephage is a media management tool. It does not host, store, or distribute any media content. All content comes from external sources you configure. Live TV/IPTV functionality depends entirely on third-party services.

## License

Cinephage is free software under the [GNU General Public License v3.0](LICENSE) or later. Copyright (C) 2025-2026 Cinephage Contributors. Distributed without warranty, without even the implied warranty of merchantability or fitness for a particular purpose.
