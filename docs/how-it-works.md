# How it works

The details behind the plugin, for the curious. You don't need any of this to use it; the [README](../README.md) covers setup.

## Searching

- Searches go to **Apple Music's catalog**, the same search the Apple Music website uses, in the country set in **Storefront**, so results match what your account can play. It uses the web player's public token, the same one playlist import uses (see [Playlist import](#playlist-import)).
- **Why not iTunes Search?** Since September 2025, Apple's public iTunes Search API silently leaves out explicit songs and albums, even when asked for them ([Apple developer forums](https://developer.apple.com/forums/thread/802700)). Albums with explicit tracks weren't found, and neither were their explicit songs.
- **iTunes Search as a backup.** If the catalog can't be reached, the plugin uses iTunes Search for the next 10 minutes and says so in the log, then tries the catalog again. Test also tells you when search is running on iTunes Search. iTunes Search allows about 20 searches a minute, so the plugin spaces those searches about 3 seconds apart, and pauses for a minute if Apple says it's searching too fast. Aurral retries anything that couldn't be searched.
- **Compilations** (soundtracks, for example) are albums too, so they're kept. A search for one artist's album also lists unrelated compilations, though, and Aurral only tries the first few results, so compilations whose title doesn't match the wanted album are listed last.
- **Time limits.** Aurral stops a search after a minute, so each search call budgets its steps: up to 10 seconds to read the web player's token (only when there's no saved one), up to 10 seconds waiting for a turn, and 10 seconds for the request itself, leaving time for the iTunes fallback. The second search for typos only runs with time to spare, and if it fails, the first results still count.
- Every search writes a line to the log with what it searched for and how many results came back.
- **Typos in Apple's catalog.** Sometimes Apple's title is spelled differently from everyone else's (for example "Fraily" for "Frailty"). When nothing in the results comes close to the title you asked for, the plugin searches again by artist and album (for songs) or by artist (for albums), and Aurral's own matching picks the right one.
- **Editions Apple Music can't stream.** Some albums are for sale on iTunes only and can't be streamed. The catalog marks which albums and songs play in Apple Music, and the plugin leaves out the rest, so gamdl isn't asked for an album it would skip track by track. With iTunes Search, album results carry no such mark, so one extra lookup checks their tracks instead; if that lookup fails, the results are returned unfiltered.

## Downloading

- The plugin runs `gamdl rip` with the song or album link, into the empty folder Aurral provides. Aurral then checks, tags and files the result like it does for any other download source.
- **Sign-in, in this order:** Wrapper v2 if **Wrapper v2 URL** is set, otherwise the **Media User Token**, otherwise the cookies file. The token is handed to gamdl through an environment variable, not on the command line, so it doesn't show up in the list of running processes.
- **One or two at a time.** Up to two downloads run at once, or one with Wrapper v2. A song gets up to 10 minutes and an album up to 28 minutes before the download is stopped.
- **File permissions.** gamdl saves files that only their owner can read. The plugin makes them readable by everyone (`644`), so other apps on your server, like Navidrome, can play them.
- **When gamdl skips every track**, for example because the edition isn't streamable or isn't available in your country, the plugin reports it as a failed download with the reason. Aurral then tries the next result or the next source.

## Quality

| Sign-in | What you get | Saved as |
| --- | --- | --- |
| Media User Token or cookies | 256 kbps AAC | `.m4a` |
| Wrapper v2 | Lossless ALAC, up to 48 kHz | `.flac` |
| Wrapper v2 with **Allow hi-res lossless** | Lossless ALAC, up to 24-bit/192 kHz | `.flac` |

**Why FLAC?** Aurral only rates lossless audio when it's FLAC, and rejects ALAC files as "quality unknown". So the plugin converts ALAC to FLAC with ffmpeg. The conversion is lossless and keeps the tags, cover art and lyrics. When Apple has no lossless version of a song, the AAC version is downloaded instead.

## Upgrades

Aurral can replace songs you already have with better copies, from download sources that say they can upgrade. This plugin is one of them.

- **With a token or cookies**, the plugin offers to upgrade 128 kbps MP3 and AAC files only. Apple's "256 kbps" AAC actually measures about 252 kbps, so Aurral labels it "AAC 192". If the plugin offered to upgrade anything below 256, it would download the same Apple song again and again.
- **With Wrapper v2**, it offers to upgrade anything that isn't FLAC yet.

## Lyrics

gamdl embeds the lyrics in each song file. When Apple has timed lyrics, they're saved in LRC format, with a timestamp on each line; otherwise the plain text is saved. No separate `.lrc` file is written.

Aurral keeps embedded lyrics and serves timed ones as synced lyrics through its Subsonic API (`getLyricsBySongId`), so apps that support it scroll the lyrics with the song. Navidrome reads them too.

## Playlist import

The plugin reads playlists straight from Apple Music's API (`amp-api.music.apple.com`), the same way the Apple Music website and gamdl do. That's why importing works without gamdl.

- **The web player's token.** Apple's API needs the public token that every visitor's browser gets. The plugin reads it from music.apple.com's own script, keeps it in the plugin's data folder (`apple-web-token.json`), and reads a new one a day before it expires, or as soon as Apple stops accepting it.
- **Public playlists.** Apple's playlists and shared ones (`music.apple.com/…/playlist/…/pl.…`) are public, so no sign-in is sent for them. An expired token or a busy Wrapper v2 can't get in the way.
- **Library playlists** (`music.apple.com/library/playlist/p.…`) need your Media User Token, the `media-user-token` cookie in your cookies file, or Wrapper v2, which lends the plugin its tokens.
- **Your token only goes to Apple.** It's sent only to Apple's API, and next-page links are only followed when they point there.
- Tracks are read 100 at a time, in order. Music videos are skipped, and up to 5,000 songs are read from one playlist.
- **gamdl as a backup.** If gamdl is installed and reading the website or the API fails in an unexpected way, the plugin asks gamdl instead, through a small Python helper (`gamdl/playlist.py`) that runs with gamdl's own Python. A clear answer from Apple, like "no such playlist" or a refused sign-in, isn't retried.
- Aurral downloads the songs through all your sources in order, and, with sync on, reads the playlist again on its own schedule.

## Settings

| Setting | What it's for |
| --- | --- |
| **Media User Token** | Your `media-user-token` from music.apple.com, for 256 kbps AAC downloads and for importing playlists in your library that you haven't shared. Not needed with Wrapper v2. |
| **Cookies file** | A Netscape `cookies.txt` from music.apple.com, used when there's no token or Wrapper. Defaults to `cookies.txt` in the plugin's data folder. |
| **Wrapper v2 URL** | For lossless, like `http://192.168.1.20:8080`. When it's set, the token and cookies aren't used. See the [lossless guide](lossless.md). |
| **Allow hi-res lossless** | With Wrapper v2: up to 24-bit/192 kHz when Apple has it, at several times the file size. Off keeps lossless at up to 48 kHz. |
| **Storefront** | The two-letter country of your Apple Music account, like `us` or `ph`. Defaults to `us`. |
| **gamdl command** | gamdl's full path, if Aurral can't find it on its own, like `/root/.local/bin/gamdl`. Defaults to `gamdl`. Only downloads need gamdl. |

## Versions

- Aurral 3.0 or newer. Plugins are still in beta in Aurral; this plugin is tested on 3.2.0.
- For downloads: gamdl 4.0 or newer, tested with 4.1.1. Playlist import doesn't need it.
- For lossless: Wrapper v2 1.0.0 exactly, and ffmpeg on the Aurral machine.

## Logs

Everything gamdl prints goes to Aurral's log, under `plugin:gamdl`. You can read it in **Settings → Status → Logs**. On the community-scripts LXC, you can also follow it live from the container's shell:

```bash
journalctl -u aurral -f | grep plugin:gamdl
```
