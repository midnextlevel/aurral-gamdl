# Apple Music (gamdl) for Aurral

An [Aurral](https://github.com/lklynet/aurral) download source that gets songs and albums from Apple Music with [gamdl](https://github.com/glomatico/gamdl), using your own Apple Music subscription.

- **Search:** Apple's public iTunes Search API, in your account's storefront. When nothing comes close to the title, for example a typo in Apple's catalog ("Fraily" for "Frailty"), it searches again by artist and album, and Aurral's matching picks the right song.
- **Download:** `gamdl rip` into the empty folder Aurral provides. Aurral then checks, tags and files the result like any other source.
- **Quality:**
  - With a Media User Token or cookies: 256 kbps AAC (`.m4a`).
  - With [Wrapper v2](https://github.com/glomatico/wrapper-v2): lossless ALAC, **saved as FLAC**. Aurral only rates lossless audio when it's FLAC and rejects ALAC files as "quality unknown". The conversion is lossless and keeps the tags, cover art and lyrics. A track Apple has no lossless version of comes down as AAC.
- **Streamable editions only:** album search skips iTunes purchase-only editions that Apple Music can't stream, so gamdl isn't run on an album it would skip track by track.
- **Synced lyrics:** timed lyrics are embedded in each file when Apple has them (plain text otherwise). Aurral keeps them and serves them as synced lyrics through its Subsonic API (`getLyricsBySongId`), so apps can scroll them with the song. Navidrome reads them too.
- **Quality upgrades:** the plugin counts as an upgrade source, so Aurral can replace 128 kbps files (for example from yt-dlp) with Apple's AAC. Apple's 256 kbps AAC measures about 252 kbps, so Aurral labels it "AAC 192"; the plugin doesn't offer to upgrade those, so it never downloads the same song twice. With Wrapper v2, it upgrades anything that isn't FLAC yet.
- Tracks and whole albums. Up to two downloads run at a time, or one with Wrapper v2.
- **Playlist import:** paste an Apple Music playlist link into Aurral's **Import playlist**, including your own library playlists. Aurral then gets the songs through all your download sources, and can keep the playlist synced.

Requires Aurral 3.0 or newer (plugins are in beta; tested on 3.2.0) and **gamdl 4.0 or newer** (tested with 4.1.1). Lossless also needs `ffmpeg` on the Aurral machine, and **Wrapper v2 1.0.0** exactly.

## Disclaimer

This is an unofficial personal project. It is not affiliated with, endorsed by or supported by Apple, the gamdl or Wrapper v2 projects, or Aurral.

- **Your own subscription, your own library.** The plugin only works with your own active Apple Music subscription, and is meant for keeping a personal copy of music you already have access to. Don't share or redistribute what you download.
- **It may break Apple's terms and the law where you live.** Apple's Media Services Terms forbid tampering with or circumventing the service's security technology, which is what gamdl and Wrapper v2 do. Copyright and anti-circumvention laws differ by country, and Apple may suspend accounts that use these tools. Check what applies to you. You use this plugin at your own risk and are responsible for how you use it.
- **No Apple software, keys or decryption code are included.** This repository contains no decryption code, Apple Music apps or APKs, keys or account data, and doesn't link to any. It runs gamdl, which you install yourself, and searches Apple's public iTunes Search API.
- Provided as is, without warranty. See [LICENSE](LICENSE).

## 1. Install gamdl where Aurral runs

gamdl has to be on the same machine (or LXC/container) as Aurral, because the plugin runs it as a command.

On a Debian/Ubuntu LXC (for example the community-scripts Aurral LXC), as root:

```bash
apt update && apt install -y pipx
PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install "gamdl[widevine]"
gamdl --version   # should print 4.x
```

Installing into `/usr/local/bin` keeps gamdl on Aurral's `PATH`. If you install it somewhere else, put the full path in the plugin's **gamdl command** setting. To update gamdl later: `PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx upgrade gamdl`.

**Docker:** the official image has Python 3 and ffmpeg but not gamdl. Build a small image on top of it:

```dockerfile
FROM ghcr.io/lklynet/aurral:latest
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv \
 && python3 -m venv /opt/gamdl \
 && /opt/gamdl/bin/pip install --no-cache-dir "gamdl[widevine]" \
 && ln -s /opt/gamdl/bin/gamdl /usr/local/bin/gamdl \
 && rm -rf /var/lib/apt/lists/*
```

## 2. Sign in: AAC or lossless

### AAC: Media User Token

Open <https://music.apple.com> in Chrome, Edge or Firefox and sign in. Open DevTools (F12) → **Application** (Firefox: **Storage**) → **Cookies** → `https://music.apple.com`, and copy the value of `media-user-token`. It lasts for months; when downloads start failing to sign in, copy a fresh one.

Or export Netscape-format cookies from music.apple.com with a browser extension and save them as `cookies.txt` in the plugin's data folder (`<Aurral data dir>/plugin-data/gamdl/cookies.txt`), or set **Cookies file** to its path.

### Lossless: Wrapper v2

Wrapper v2 is gamdl's companion server. It runs Apple Music's Android libraries in Docker and signs in with your Apple ID. Its own [README](https://github.com/glomatico/wrapper-v2) is the reference; in short:

1. **Pick a Docker host.** It needs Linux x86-64 or ARM64, Docker with Compose 2.24+, and the `SYS_ADMIN` and `SYS_CHROOT` capabilities, because it uses namespaces and chroot. A VM is the safe choice. Docker nested in an LXC may not allow it.
2. **Get the exact Apple Music APK** it supports: **3.6.0-beta, build 1109**, for your architecture (`.apk` or `.apkm`). You supply this yourself; the build checks its hashes and refuses anything else.
3. **Build and start it** on that host:
   ```bash
   git clone https://github.com/glomatico/wrapper-v2.git && cd wrapper-v2
   ./tools/build-docker.sh /path/to/AppleMusic.apkm
   ```
   The first build downloads the Android NDK and toolchains, so it takes a while and needs a few GB of disk. The image it builds contains Apple's libraries: keep it private and never push it to a registry.
4. **Let Aurral reach it.** Wrapper listens only on `127.0.0.1:8080` by default. Next to `compose.yaml`, create `compose.override.yaml` with your host's LAN address:
   ```yaml
   services:
     wrapper:
       ports: !override
         - "192.168.1.20:8080:80"
   ```
   Then `docker compose up -d` and check it from the Aurral machine: `curl http://192.168.1.20:8080/info`.
   **Never expose Wrapper to the internet** (no port forward, no reverse proxy). It has no password, and `/session/credentials` hands out your Apple account session.
5. **Sign in once**, from a shell on the Aurral machine, with any song link (Apple Music → Share → Copy Link):
   ```bash
   gamdl --no-config rip --auth-mode wrapper --wrapper-url http://192.168.1.20:8080 \
     --output-dir /tmp/gamdl-test --no-database --song-codec-priority alac-lossless "PASTE_SONG_LINK"
   rm -rf /tmp/gamdl-test
   ```
   gamdl asks for your Apple ID, password and two-factor code. Wrapper keeps the session in its Docker volume, so the plugin never needs your password. Don't delete that volume (`docker compose down -v` does), or you'll have to sign in again.

## 3. Install the plugin

Either:

- **From GitHub:** in Aurral, **Settings → Plugins**, paste `https://github.com/midnextlevel/aurral-gamdl`. Aurral finds the plugin in the `gamdl` folder.
- **By hand:** copy this repository's `gamdl` folder to `<Aurral data dir>/plugins/gamdl/` (on the community-scripts LXC: `/opt/aurral_data/plugins/gamdl/`), then open **Settings → Plugins**.

Then on the plugin's page:

1. For AAC, fill in **Media User Token** (or use a cookies file). For lossless, fill in **Wrapper v2 URL** instead, and turn on **Allow hi-res lossless** if you want up to 24-bit/192 kHz (several times the file size).
2. Set **Storefront** to your Apple Music account's country, for example `ph` or `us`.
3. Press **Test**. It checks gamdl runs, search works, and for lossless that Wrapper is reachable and signed in and ffmpeg is installed.
4. Turn the plugin on, and order it among your sources in **Settings → Downloads** (top is searched first).
5. To replace older lossy files with lossless ones, turn on **Automatic upgrades** in **Settings → Downloads → Advanced quality**.

## 4. Import Apple Music playlists

In Aurral, open **Import playlist**, choose **Apple Music**, and paste a playlist link:

| Playlist | Link to paste | Sign-in needed |
| --- | --- | --- |
| One of yours, shared | In Apple Music: the playlist → **•••** → **Share Playlist** → **Copy Link**. Looks like `https://music.apple.com/ph/playlist/name/pl.u-…` | No |
| One of yours, from your library | On <https://music.apple.com>, open it under **Library → Playlists** and copy the address bar. Looks like `https://music.apple.com/library/playlist/p.…` | Yes: token, cookies or Wrapper v2 |
| Apple's own playlists | **Share → Copy Link**, like `https://music.apple.com/ph/playlist/name/pl.…` | No |

Music videos in a playlist are skipped, and up to 5000 songs are imported. Aurral downloads the songs through your sources in priority order, so they don't all have to come from Apple Music. Turn on sync to have Aurral read the playlist again on its schedule.

The plugin reads playlists with a small Python helper (`gamdl/playlist.py`, kept next to `index.js`) that uses gamdl's own Python, which it finds from the gamdl command. Import your own playlists while your subscription is active.

## Troubleshooting

Everything gamdl prints goes to the Aurral log under `plugin:gamdl` (**Settings → Status → Logs**, or `journalctl -u aurral -f | grep plugin:gamdl`).

| Message | Fix |
| --- | --- |
| `Can't run "gamdl"` | gamdl isn't on Aurral's `PATH`. Set **gamdl command** to the output of `which gamdl`. |
| `gamdl failed: Session: Authentication failed` | The token or cookies expired, or the subscription isn't active. Copy a fresh `media-user-token`. |
| `Wrapper v2 is signed out` / `not signed in` | Run the sign-in command from step 2 again. |
| `Can't reach Wrapper v2` | Check the container is running and the URL uses the host's LAN address, not 127.0.0.1. |
| `Unsupported Wrapper v2 version` | gamdl 4.1 needs Wrapper v2 1.0.0 exactly. Update both together. |
| `Lossless downloads need ffmpeg` | `apt install ffmpeg` on the Aurral machine. |
| `Apple Music search is busy` / `rate limiting` | Apple allows about 20 searches a minute. The plugin backs off on its own; Aurral retries later. |
| `can't load gamdl` (import) | The plugin found a Python without gamdl. Set **gamdl command** to gamdl's full path (`which gamdl`). |
| `Couldn't read the playlist: …` | For library playlists, check the token. For shared ones, check the link opens in a browser. |
| `Apple Music can't stream this release` | Apple Music doesn't stream that edition (iTunes purchase-only), or it isn't in your account's country. Aurral moves on to the next result or source. If it says *storefront*, check Storefront matches your account. |
| A track isn't found | It isn't in your storefront's catalog, or the title differs a lot. Try **Manual Search** in Aurral. |

## When your subscription ends

gamdl and Wrapper v2 only work while your Apple Music subscription is active. Songs already downloaded stay in your library afterwards.

## License

MIT. See [LICENSE](LICENSE).
