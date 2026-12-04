# Lossless downloads with Wrapper v2

By default the plugin downloads Apple Music's 256 kbps AAC, the quality the Apple Music app streams. This guide adds **lossless**: audio with nothing lost to compression, at CD quality (16-bit) or, if you like, hi-res (up to 24-bit/192 kHz).

It's optional, and it's a bigger job than the basic setup. Make sure the [basic setup](../README.md#setup) works first.

## How it works

Apple Music's website only plays AAC; lossless is only available in Apple's own apps. **[Wrapper v2](https://github.com/glomatico/wrapper-v2)**, made by the gamdl author, runs the Apple Music Android app's libraries in a Docker container, so gamdl can ask it for lossless files. You sign in to Wrapper with your Apple ID once, and the plugin then uses Wrapper in place of the Media User Token.

Apple sends lossless audio as ALAC. Aurral doesn't recognize ALAC's quality, so the plugin converts every lossless file to **FLAC**. Nothing is lost in the conversion, and tags, cover art and lyrics are kept.

## What you need

- **A Linux machine with Docker** (x86-64 or ARM64), with Docker Compose 2.24 or newer. A virtual machine is the safe choice. Docker inside an LXC may not work, because Wrapper needs the `SYS_ADMIN` and `SYS_CHROOT` permissions.
- **A specific Apple Music Android app file:** version **3.6.0-beta, build 1109**, for your machine's architecture, as an `.apk` or `.apkm` file. You have to supply it yourself. Wrapper checks the file and refuses any other version.
- **Wrapper v2 version 1.0.0** exactly, which is what gamdl 4.1 works with.
- **ffmpeg on the Aurral machine,** for the FLAC conversion. On an LXC: `apt install -y ffmpeg`. The Aurral Docker image already has it.
- A few GB of free disk space on the Docker machine, for the first build.

> **Never make Wrapper reachable from the internet.** No port forwarding, no reverse proxy. It has no password, and it hands out your Apple account session to anyone who asks. Keep it on your home network only.

## Step 1: Build and start Wrapper

On the Docker machine:

```bash
git clone https://github.com/glomatico/wrapper-v2.git
cd wrapper-v2
./tools/build-docker.sh /path/to/AppleMusic.apkm
```

Replace `/path/to/AppleMusic.apkm` with where your app file is. The first build downloads Android build tools, so it takes a while.

The image this builds contains Apple's libraries. Keep it on your machine, and never upload it to Docker Hub or any other registry.

Wrapper's own [README](https://github.com/glomatico/wrapper-v2) has more detail if you get stuck.

## Step 2: Let Aurral reach it

Out of the box, Wrapper only accepts connections from the Docker machine itself. To let Aurral connect, create a file called `compose.override.yaml` next to Wrapper's `compose.yaml`, with your Docker machine's local network address in it (here `192.168.1.20`; use yours):

```yaml
services:
  wrapper:
    ports: !override
      - "192.168.1.20:8080:80"
```

Start it:

```bash
docker compose up -d
```

Then check it from the Aurral machine:

```bash
curl http://192.168.1.20:8080/info
```

If you get a reply, Aurral can reach Wrapper.

## Step 3: Sign in to Apple Music, once

Copy the link of any song (in Apple Music: **Share → Copy Link**). Then, from a shell on the Aurral machine, run this with your Wrapper address and the song link:

```bash
gamdl --no-config rip --auth-mode wrapper --wrapper-url http://192.168.1.20:8080 \
  --output-dir /tmp/gamdl-test --no-database --song-codec-priority alac-lossless "PASTE_SONG_LINK"
rm -rf /tmp/gamdl-test
```

gamdl asks for your Apple ID, password and two-factor code. Wrapper then keeps you signed in, so the plugin never needs your password.

Wrapper stores the sign-in in its Docker volume. If you delete that volume (`docker compose down -v` does), you'll have to sign in again.

## Step 4: Switch the plugin to lossless

On the plugin's page in Aurral (**Settings → Plugins → Apple Music (gamdl)**):

1. Fill in **Wrapper v2 URL**, for example `http://192.168.1.20:8080`. Once it's set, the plugin uses Wrapper and ignores the Media User Token and cookies.
2. Optional: turn on **Allow hi-res lossless** to get up to 24-bit/192 kHz when Apple has it. Hi-res files are several times bigger. Left off, you get lossless up to 48 kHz.
3. Press **Test**. It checks that Wrapper is reachable and signed in, and that ffmpeg is installed.
4. To replace the songs you already have with lossless versions, turn on **Automatic upgrades** in **Settings → Downloads → Advanced quality**. With Wrapper, the plugin offers to upgrade any song that isn't FLAC yet.

A few things change with lossless:

- Downloads run one at a time instead of two, since the files are much bigger.
- If Apple has no lossless version of a song, you get the AAC version instead.

## Something not working?

| What you see | What to do |
| --- | --- |
| `Wrapper v2 is signed out` or `not signed in` | Sign in again ([step 3](#step-3-sign-in-to-apple-music-once)). |
| `Can't reach Wrapper v2` | Check that the container is running, and that **Wrapper v2 URL** uses the Docker machine's network address, not `127.0.0.1`. |
| `Unsupported Wrapper v2 version` | gamdl 4.1 needs Wrapper v2 1.0.0 exactly. Update both together. |
| `Lossless downloads need ffmpeg` | Install ffmpeg on the Aurral machine: `apt install -y ffmpeg`. |

For everything else, see [Something not working?](../README.md#something-not-working) in the main README.
