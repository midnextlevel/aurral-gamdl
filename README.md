# Apple Music (gamdl) for Aurral

Get songs, albums and playlists from your own Apple Music subscription, straight into [Aurral](https://github.com/lklynet/aurral).

This plugin connects Aurral to [gamdl](https://github.com/glomatico/gamdl), a free tool that downloads from Apple Music. After a one-time setup, you keep requesting music in Aurral the way you always do, and Aurral can now get it from Apple Music.

## What you get

- **Songs and albums from Apple Music**, in the same quality the Apple Music app streams.
- **Your Apple Music playlists in Aurral.** Paste a playlist link and Aurral brings in every song. It can keep the playlist in sync as you add songs. This part works even without gamdl.
- **Lyrics that scroll with the song.** When Apple has timed lyrics, they're saved inside each song, and music apps that support synced lyrics show them line by line.
- **Better copies of low-quality songs.** Aurral can swap 128 kbps songs, like ones from YouTube, for the Apple Music version.
- **Lossless (optional).** With some extra setup you can get CD quality or better, saved as FLAC. See the [lossless guide](docs/lossless.md).

## What you need

- Aurral 3.0 or newer (tested on 3.2.0)
- An active Apple Music subscription, for downloads
- A few minutes on the command line of the machine where Aurral runs, to install gamdl once

Only downloads need gamdl. If you just want your playlists, see [Only want playlist sync?](#only-want-playlist-sync)

## Disclaimer

Please read this before you use the plugin.

- **This is an unofficial personal project.** It isn't made, endorsed or supported by Apple, the gamdl or Wrapper v2 projects, or Aurral.
- **Use it only with your own subscription, for your own listening.** Don't share or redistribute the music you download.
- **It may break Apple's terms and the law where you live.** Apple's Media Services Terms forbid getting around the security technology that protects its music, and that's what gamdl and Wrapper v2 do. Copyright laws are different in every country, and Apple may suspend accounts that use tools like these. Check what applies to you. You use this plugin at your own risk, and you're responsible for how you use it.
- **No Apple software is included.** This repository has no Apple apps or APKs, keys, account data or decryption code, and doesn't link to any. It runs gamdl, which you install yourself, uses Apple's public iTunes search, and reads playlists the same way the Apple Music website does.
- **No warranty.** The plugin is provided as is. See [LICENSE](LICENSE).

## Only want playlist sync?

If you only want your Apple Music playlists in Aurral, and the songs can come from your other download sources (like yt-dlp or Soulseek), you can skip gamdl entirely:

1. Add the plugin to Aurral, as in [step 2](#step-2-add-the-plugin-to-aurral) below.
2. On the plugin's page, under **Adds**, turn off **Tracks and albums**, and leave **Apple Music** on.
3. Turn the plugin on and press **Test**. It should say the plugin only imports Apple Music playlists.
4. [Import your playlists](#import-an-apple-music-playlist).

Apple's playlists and ones you've shared need no sign-in at all. For playlists in your library that you haven't shared, also add your Media User Token ([step 3](#step-3-connect-your-apple-music-account)).

## Setup

### Step 1: Install gamdl

gamdl has to be installed on the same machine as Aurral, because the plugin runs it there.

**Proxmox LXC, Debian or Ubuntu** (for example, the community-scripts Aurral LXC)

Open a shell inside the container. On Proxmox, click the container, then **Console**, or run `pct enter <container ID>` on the Proxmox host. Then run these as root:

```bash
apt update && apt install -y pipx
PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install "gamdl[widevine]"
gamdl --version
```

If the last command prints a version starting with `4`, gamdl is ready.

<details>
<summary><b>Docker</b></summary>

The official Aurral image doesn't include gamdl, so you build a small image on top of it. Save this as `Dockerfile` in an empty folder:

```dockerfile
FROM ghcr.io/lklynet/aurral:latest
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv \
 && python3 -m venv /opt/gamdl \
 && /opt/gamdl/bin/pip install --no-cache-dir "gamdl[widevine]" \
 && ln -s /opt/gamdl/bin/gamdl /usr/local/bin/gamdl \
 && rm -rf /var/lib/apt/lists/*
```

Build it with `docker build -t aurral-gamdl .` in that folder, then use `aurral-gamdl` as the image in your Compose file or Unraid template, in place of `ghcr.io/lklynet/aurral`. Your settings and library stay where they are.

</details>

### Step 2: Add the plugin to Aurral

1. In Aurral, go to **Settings → Plugins**.
2. Press **Install from link** at the top of the page (on Aurral 3.2 and older, the box is already on the page). Paste this link and press **Check**:
   ```
   https://github.com/midnextlevel/aurral-gamdl
   ```
3. Press **Install**.

<details>
<summary>Prefer to copy the files yourself?</summary>

Download this repository (**Code → Download ZIP**), and copy its `gamdl` folder into Aurral's plugins folder, so you end up with `plugins/gamdl/manifest.json`. The **Install from link** box in **Settings → Plugins** shows where that folder is. On the community-scripts LXC, it's `/opt/aurral_data/plugins/`.

</details>

### Step 3: Connect your Apple Music account

The plugin signs in to Apple Music with a key from your account called the **Media User Token**. Here's how to copy it:

1. On a computer, open <https://music.apple.com> in Chrome, Edge or Firefox, and sign in.
2. Press **F12** to open the developer tools.
3. Go to **Application** (in Firefox: **Storage**), then **Cookies**, then `https://music.apple.com`.
4. Find `media-user-token` in the list, and copy its value. It's a long line of letters and numbers.
5. In Aurral, open the plugin's page (**Settings → Plugins → Apple Music (gamdl)**), and paste it into **Media User Token**.

The token works for months. If downloads start failing with a sign-in error, copy a new one the same way.

> **Keep your token private.** Anyone who has it can use your Apple Music account.

<details>
<summary>Prefer a cookies file?</summary>

Export your music.apple.com cookies in Netscape format with a browser extension. Save the file as `cookies.txt` in the plugin's data folder (`plugin-data/gamdl/` inside Aurral's data folder), or put its full path in the plugin's **Cookies file** setting. Leave **Media User Token** empty.

</details>

### Step 4: Test it and turn it on

Still on the plugin's page:

1. Set **Storefront** to your Apple Music account's country, as a two-letter code: `us`, `gb`, `ph`, and so on.
2. Press **Test**. It checks that gamdl runs and that Apple Music search works.
3. Turn the plugin on.
4. Go to **Settings → Downloads** and put Apple Music where you want it in your list of download sources. Aurral tries them from top to bottom.
5. Optional: to let Aurral replace low-quality songs with Apple Music versions, turn on **Automatic upgrades** in **Settings → Downloads → Advanced quality**.

You're done. Request a song or album in Aurral, and it can now come from Apple Music.

## Import an Apple Music playlist

1. In Aurral, open **Import playlist** and choose **Apple Music**.
2. Paste the playlist's link:
   - **Apple's playlists, or yours that you've shared:** in Apple Music, open the playlist, tap **•••**, then **Share Playlist → Copy Link**.
   - **A playlist in your library that you haven't shared:** on <https://music.apple.com>, open it under **Library → Playlists**, and copy the address from the browser's address bar. This kind needs your Media User Token ([step 3](#step-3-connect-your-apple-music-account)).
3. To have Aurral pick up songs you add to the playlist later, turn on sync.

Aurral then gets the songs through all your download sources in order, so they don't all have to come from Apple Music. Music videos are skipped, and up to 5,000 songs are brought in from one playlist.

## Lossless (optional)

Out of the box, you get the same quality the Apple Music app streams: 256 kbps AAC. To most ears it sounds the same as CD quality.

Apple also has lossless versions of most songs. To get them, you need **Wrapper v2**, a companion server that runs in Docker. It's a bigger project: you need a Linux machine with Docker, and you have to supply a specific Apple Music Android app file yourself. If you want to try it, follow the [lossless guide](docs/lossless.md).

## Something not working?

The plugin writes what it does to Aurral's log. Go to **Settings → Status → Logs** and look for lines that start with `plugin:gamdl`.

| What you see | What to do |
| --- | --- |
| `Can't run "gamdl"` or `Can't find "gamdl"` | Aurral can't find gamdl. On the Aurral machine, run `which gamdl`, and paste what it prints into the plugin's **gamdl command** setting. If you only import playlists, turn off **Tracks and albums** on the plugin's page instead. |
| `Authentication failed` | Your token expired, or your subscription isn't active. Copy a new Media User Token ([step 3](#step-3-connect-your-apple-music-account)). |
| `Apple Music can't stream this release` | That version of the album is only sold on iTunes, or isn't available in your country. Aurral moves on to the next result by itself. If the message mentions the *storefront*, check that **Storefront** matches your account's country. |
| `Apple Music search is busy` | Apple allows about 20 searches a minute. The plugin waits, and Aurral tries again later. Nothing to do. |
| A song isn't found | It may not be on Apple Music in your country, or its title is very different there. Try **Manual Search** in Aurral. |
| Explicit songs or albums aren't found | Press **Test**. If it says search only works through iTunes Search, Apple Music's catalog couldn't be reached, and iTunes Search leaves out explicit releases. The log says why, and the plugin tries the catalog again every 10 minutes. |
| `need a Media User Token` when importing | It's a playlist in your library that you haven't shared. Add your Media User Token ([step 3](#step-3-connect-your-apple-music-account)), or share the playlist and paste its shared link. |
| `Couldn't find the web player's script` (or `token`) | Apple changed its website, and the plugin needs an update. If gamdl is installed, the plugin reads playlists through gamdl in the meantime. |
| `Couldn't read the playlist` | For a library playlist, check your token. For a shared one, check that the link opens in a browser. |

For lossless problems, see the [lossless guide](docs/lossless.md#something-not-working).

## Keeping it up to date

- **The plugin:** when there's a new version, an **Update** button shows on the plugin in **Settings → Plugins**, and Aurral 3.3 and newer also lets you know in your inbox. If you copied the files yourself, replace the `gamdl` folder with the new one instead.
- **gamdl:** on an LXC, run `PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx upgrade gamdl`. On Docker, build your image again.

## When your subscription ends

The plugin only works while your Apple Music subscription is active. Songs you've already downloaded stay in your library.

## More details

Want to know how it searches, why lossless is saved as FLAC, or how upgrades are decided? See [How it works](docs/how-it-works.md).

## License

MIT. See [LICENSE](LICENSE).
