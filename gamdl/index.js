// Aurral plugin: Apple Music downloads through gamdl (https://github.com/glomatico/gamdl).
// Search uses Apple's public iTunes Search API. Downloads run `gamdl rip` into the
// empty staging folder Aurral hands us, and Aurral checks and files the result.
//
// Two modes:
// - Token or cookies: 256 kbps AAC (.m4a).
// - Wrapper v2: lossless ALAC, repackaged as FLAC because Aurral only rates
//   lossless audio when it is FLAC. The conversion is lossless and keeps tags
//   and cover art.

import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEARCH_URL = "https://itunes.apple.com/search";
const LOOKUP_URL = "https://itunes.apple.com/lookup";
const SEARCH_LIMIT = 25;
// Apple allows roughly 20 iTunes searches a minute. Space them out, and throw
// instead of queueing past Aurral's 1-minute search timeout, because a thrown
// error is "service busy" while a timeout counts against the plugin.
const SEARCH_GAP_MS = 3_000;
const MAX_SEARCH_WAIT_MS = 40_000;
const RATE_LIMIT_PAUSE_MS = 60_000;

// Aurral gives a download 30 minutes. Stop gamdl before that so a slow
// download fails with a clear message instead of a timeout.
const TRACK_DEADLINE_MS = 10 * 60_000;
const ALBUM_DEADLINE_MS = 28 * 60_000;
// Wrapper v2 serves one request at a time, so lossless runs one gamdl at once.
const MAX_RUNNING = { aac: 2, lossless: 1 };

const AUDIO_EXTENSIONS = new Set([".m4a", ".mp4", ".mp3", ".flac"]);
const APPLE_URL = /^https:\/\/music\.apple\.com\/[a-z]{2}\/(song|album)\/\d+$/;
// Tiers an Apple AAC download beats in Aurral's eyes. Apple's 256 kbps AAC
// measures about 252 kbps, and Aurral rates AAC as 256 only from 256 kbps up,
// so it files Apple's songs as AAC 192. Offering upgrades for anything rated
// 192 or above would download the same song again for nothing.
const AAC_BEATS = new Set(["mp3-128", "m4a-128"]);
// Aurral's own minimum title similarity for a match.
const CLOSE_TITLE = 0.7;

// ---------- settings ----------

function storefrontOf(settings) {
  const value = String(settings.storefront ?? "")
    .trim()
    .toLowerCase();
  if (!value) return "us";
  if (!/^[a-z]{2}$/.test(value))
    throw new Error(`Storefront should be a two-letter country code like ph, not "${value}"`);
  return value;
}

function commandOf(settings) {
  return String(settings.gamdlPath ?? "").trim() || "gamdl";
}

function wrapperUrlOf(settings) {
  const value = String(settings.wrapperUrl ?? "").trim().replace(/\/+$/, "");
  if (!value) return null;
  if (!/^https?:\/\/[^\s/]+$/.test(value))
    throw new Error(`Wrapper v2 URL should look like http://192.168.1.20:8080, not "${value}"`);
  return value;
}

function modeOf(settings, dataFolder) {
  const wrapperUrl = wrapperUrlOf(settings);
  if (wrapperUrl)
    return {
      lossless: true,
      wrapperUrl,
      args: ["--auth-mode", "wrapper", "--wrapper-url", wrapperUrl],
      codecs: settings.hires === true ? "alac,aac" : "alac-lossless,aac",
      env: {},
      cookies: null,
    };
  const base = { lossless: false, wrapperUrl: null, codecs: "aac,aac-web" };
  const token = String(settings.mediaUserToken ?? "").trim();
  // The token goes in gamdl's environment, not its arguments, so it never
  // shows up in a process list.
  if (token)
    return {
      ...base,
      args: ["--auth-mode", "media-user-token"],
      env: { GAMDL_RIP_MEDIA_USER_TOKEN: token },
      cookies: null,
    };
  const cookies = String(settings.cookiesPath ?? "").trim() || path.join(dataFolder, "cookies.txt");
  return { ...base, args: ["--auth-mode", "cookies", "--cookies-path", cookies], env: {}, cookies };
}

async function checkAuth(mode) {
  if (!mode.cookies) return;
  try {
    await access(mode.cookies);
  } catch {
    throw new Error(
      `Set a Wrapper v2 URL or a Media User Token, or put an Apple Music cookies.txt at ${mode.cookies}`,
    );
  }
}

// Whether this source can beat the user's current file. Aurral checks every
// file anyway; this only avoids downloads that can't win.
function worthUpgrading(upgrade, mode) {
  const tier = upgrade?.currentTier ?? null;
  if (!upgrade || !tier) return true;
  return mode.lossless ? !tier.startsWith("flac-") : AAC_BEATS.has(tier);
}

// ---------- fallback search ----------
// Apple's search needs the words to match, so a catalog typo ("Fraily" for
// "Frailty") or a differently worded title finds nothing. When no result comes
// close, a second search by artist and album (or artist alone) lists the
// candidates, and Aurral's matching picks the right one.

const normalize = (value) =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function similarity(a, b) {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    previous = current;
  }
  return 1 - previous[right.length] / Math.max(left.length, right.length);
}

const sameArtist = (a, b) => {
  const left = normalize(a);
  const right = normalize(b);
  return Boolean(left && right) && (left.includes(right) || right.includes(left) || similarity(left, right) >= CLOSE_TITLE);
};

const isClose = (results, artist, title) =>
  results.some((result) => sameArtist(result.artist, artist) && similarity(result.title, title) >= CLOSE_TITLE);

function mergeResults(first, second) {
  const seen = new Set(first.map((result) => result.id));
  return [...first, ...second.filter((result) => !seen.has(result.id))].slice(0, 50);
}

// ---------- iTunes search ----------

let nextSearchAt = 0;

async function itunesSearch(params, url = SEARCH_URL) {
  const now = Date.now();
  const at = Math.max(now, nextSearchAt);
  if (at - now > MAX_SEARCH_WAIT_MS)
    throw new Error("Apple Music search is busy (about 20 searches a minute). Try again shortly.");
  nextSearchAt = at + SEARCH_GAP_MS;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));

  const query = new URLSearchParams({ media: "music", limit: String(SEARCH_LIMIT), ...params });
  const response = await fetch(`${url}?${query}`, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 403 || response.status === 429) {
    nextSearchAt = Date.now() + RATE_LIMIT_PAUSE_MS;
    throw new Error(`Apple Music search is rate limiting (HTTP ${response.status}). Pausing for a minute.`);
  }
  if (!response.ok) throw new Error(`Apple Music search answered HTTP ${response.status}`);
  const body = await response.json();
  return Array.isArray(body?.results) ? body.results : [];
}

const searchTerm = (...parts) =>
  parts
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ")
    .trim();

// Album search lists iTunes Store purchase-only editions too, which Apple
// Music can't stream (gamdl then skips every track). Album results carry no
// streaming flag, so one lookup lists the albums' tracks with theirs, and
// albums whose tracks are all unstreamable are dropped. Albums the lookup
// doesn't cover are kept, so a short or failed lookup never hides one.
async function streamableAlbums(results, storefront) {
  if (!results.length) return results;
  const ids = results.map((result) => result.id);
  let items;
  try {
    items = await itunesSearch({ id: ids.join(","), entity: "song", country: storefront, limit: "200" }, LOOKUP_URL);
  } catch (error) {
    console.log(`Couldn't check which albums stream: ${error.message}`);
    return results;
  }
  const streamable = new Map();
  for (const item of items) {
    if (item?.wrapperType !== "track" || item.kind !== "song" || !item.collectionId) continue;
    const id = String(item.collectionId);
    streamable.set(id, streamable.get(id) === true || item.isStreamable !== false);
  }
  const kept = results.filter((result) => streamable.get(result.id) !== false);
  const dropped = results.filter((result) => streamable.get(result.id) === false);
  if (dropped.length)
    console.log(`Skipping ${dropped.length} album(s) Apple Music can't stream: ${dropped.map((r) => `"${r.title}" (${r.id})`).join(", ")}`);
  return kept;
}

// Clean versions last, so the original is tried first when both match.
const cleanLast = (items, field) =>
  [...items].sort((a, b) => (a[field] === "cleaned") - (b[field] === "cleaned"));

const quality = (mode) => (mode.lossless ? { format: "flac", bitrate: null } : { format: "m4a", bitrate: 256 });

function trackResult(item, storefront, mode) {
  if (item?.kind !== "song" || item.isStreamable === false) return null;
  if (!item.trackId || !item.trackName || !item.artistName) return null;
  return {
    id: String(item.trackId),
    title: item.trackName,
    artist: item.artistName,
    album: item.collectionName ?? null,
    durationMs: Number.isFinite(item.trackTimeMillis) ? item.trackTimeMillis : null,
    ...quality(mode),
    data: { url: `https://music.apple.com/${storefront}/song/${item.trackId}` },
  };
}

function albumResult(item, storefront, mode) {
  if (item?.wrapperType !== "collection" || item.collectionType !== "Album") return null;
  if (!item.collectionId || !item.collectionName || !item.artistName) return null;
  const year = Number.parseInt(String(item.releaseDate ?? "").slice(0, 4), 10);
  return {
    id: String(item.collectionId),
    // Apple names singles and EPs "Title - Single" / "Title - EP".
    title: item.collectionName.replace(/\s+-\s+(Single|EP)$/i, ""),
    artist: item.artistName,
    year: Number.isFinite(year) ? year : null,
    trackCount: Number.isFinite(item.trackCount) ? item.trackCount : null,
    ...quality(mode),
    data: { url: `https://music.apple.com/${storefront}/album/${item.collectionId}` },
  };
}

// ---------- running commands ----------

let running = 0;
const waiting = [];

function acquire(limit) {
  if (running < limit) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

function errorFromOutput(lines, code, mode) {
  // gamdl lists failures as "✗ <what>: <why>" after the progress display.
  const failures = lines.filter((line) => line.includes("✗")).map((line) => line.replace(/^.*✗\s*/, ""));
  // Skipped tracks print as "↷ <title>: skipped (<why>)".
  const skipped = lines.filter((line) => /^\s*↷ .*: skipped/.test(line));
  if (!failures.length && skipped.length) {
    const reasons = [...new Set(skipped.map((line) => line.match(/: skipped \((.+?)\)\s*$/)?.[1] ?? "skipped"))];
    let hint = "";
    if (reasons.some((reason) => /not streamable/i.test(reason)))
      hint = " It's likely an iTunes purchase-only edition.";
    else if (reasons.some((reason) => /storefront/i.test(reason)))
      hint = " Check that Storefront matches your Apple Music account's country.";
    return new Error(
      `Apple Music can't stream this release: gamdl skipped ${skipped.length === 1 ? "the track" : `all ${skipped.length} tracks`} (${reasons.join("; ")}).${hint}`.slice(0, 500),
    );
  }
  let detail = failures.join("; ") || lines.filter((line) => line.trim()).at(-1) || `exit code ${code}`;
  // A signed-out Wrapper makes gamdl ask for an Apple ID, which it can't here.
  if (mode?.lossless && /interactive terminal|not authenticated/i.test(detail))
    detail += ". Wrapper v2 is signed out: sign in again from a shell (see the plugin's README)";
  return new Error(`gamdl failed: ${detail.slice(0, 500)}`);
}

function runCommand(command, args, { env = {}, timeoutMs, onLine = () => {}, what = command, keepStdout = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, NO_COLOR: "1", COLUMNS: "200", PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // `lines` holds the last 200 lines of both streams for messages and logs.
    // With keepStdout, stdout is kept whole instead, for a JSON answer.
    const lines = [];
    let stdout = "";
    let timedOut = false;
    const collect = (stream) => {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        const parts = (rest + chunk).split(/\r?\n|\r/);
        rest = parts.pop();
        for (const line of parts) {
          if (!line.trim()) continue;
          onLine(line);
          lines.push(line);
          if (lines.length > 200) lines.shift();
        }
      });
      stream.on("end", () => rest.trim() && lines.push(rest));
    };
    if (keepStdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > 20_000_000) child.kill("SIGKILL");
      });
    } else collect(child.stdout);
    collect(child.stderr);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? Object.assign(new Error(`Can't run "${command}"`), { missing: true }) : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${what} didn't finish within ${Math.max(1, Math.round(timeoutMs / 60_000))} minute(s)`));
      else resolve({ code, lines, stdout });
    });
  });
}

function missingGamdl(error, settings) {
  if (!error.missing) return error;
  return new Error(
    `Can't run "${commandOf(settings)}". Install gamdl on the Aurral machine, or set "gamdl command" to its full path.`,
  );
}

function missingFfmpeg(error) {
  if (!error.missing) return error;
  return new Error(`${error.message}. Lossless downloads need ffmpeg on the Aurral machine (apt install ffmpeg).`);
}

// ---------- ALAC to FLAC ----------

// The first audio stream's codec, read from what ffmpeg prints about its input.
// Only ffmpeg is needed: Aurral's Docker image (3.3.0 and newer) has no ffprobe.
// With no output file, ffmpeg lists the input and then exits with an error.
const AUDIO_STREAM = /Stream #\d+:\d+[^:]*: Audio: ([\w-]+)/;

async function codecOf(file) {
  let codec = null;
  const { lines } = await runCommand("ffmpeg", ["-nostdin", "-hide_banner", "-i", file], {
    timeoutMs: 60_000,
    what: "ffmpeg",
    onLine: (line) => {
      codec ??= AUDIO_STREAM.exec(line)?.[1] ?? null;
    },
  }).catch((error) => {
    throw missingFfmpeg(error);
  });
  if (!codec) throw new Error(`ffmpeg couldn't read ${path.basename(file)}: ${lines.at(-1) ?? "no audio stream"}`);
  return codec;
}

async function alacToFlac(file) {
  const target = file.replace(/\.m4a$/i, ".flac");
  const { code, lines } = await runCommand(
    "ffmpeg",
    [
      "-nostdin", "-v", "error", "-y",
      "-i", file,
      "-map", "0:a:0", "-map", "0:v?",
      "-c:a", "flac", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-map_metadata", "0",
      // MP4 container details that mean nothing in a FLAC file.
      "-metadata", "major_brand=", "-metadata", "minor_version=", "-metadata", "compatible_brands=",
      target,
    ],
    { timeoutMs: 10 * 60_000, what: "ffmpeg" },
  ).catch((error) => {
    throw missingFfmpeg(error);
  });
  if (code !== 0) throw new Error(`ffmpeg couldn't convert ${path.basename(file)} to FLAC: ${lines.at(-1) ?? `exit code ${code}`}`);
  await rm(file);
  return { file: target, size: (await stat(target)).size };
}

// Turn every ALAC .m4a into FLAC. AAC files (a track with no lossless version)
// stay as they are.
async function losslessAsFlac(files) {
  const out = [];
  for (const entry of files) {
    const isAlac = path.extname(entry.file).toLowerCase() === ".m4a" && (await codecOf(entry.file)) === "alac";
    out.push(isAlac ? await alacToFlac(entry.file) : entry);
  }
  return out;
}

// ---------- gamdl ----------

async function rip({ settings, dataFolder, directory, url, deadlineMs }) {
  if (typeof url !== "string" || !APPLE_URL.test(url)) throw new Error("Result has no Apple Music link");
  const mode = modeOf(settings, dataFolder);
  // Leave time after gamdl for the FLAC conversion.
  const deadline = Date.now() + deadlineMs - (mode.lossless ? 4 * 60_000 : 0);
  await checkAuth(mode);

  await acquire(mode.lossless ? MAX_RUNNING.lossless : MAX_RUNNING.aac);
  let temp = null;
  try {
    temp = await mkdtemp(path.join(dataFolder, "tmp-"));
    const timeoutMs = deadline - Date.now();
    if (timeoutMs < 60_000) throw new Error("Waited too long for another gamdl download to finish");
    const args = [
      "--no-config",
      "rip",
      ...mode.args,
      "--output-dir",
      directory,
      "--temp-path",
      temp,
      "--song-codec-priority",
      mode.codecs,
      "--no-database",
      "--no-progress",
      "--no-lyrics-file",
      // Timed lyrics inside the file, which Aurral keeps and Navidrome serves
      // as synced. gamdl falls back to plain text when Apple has no timing.
      "--embedded-lyrics-format",
      "lrc",
      "--no-save-cover",
      "--no-tracebacks",
      url,
    ];
    console.log(`gamdl rip ${url} (${mode.codecs})`);
    const { code, lines } = await runCommand(commandOf(settings), args, {
      env: mode.env,
      timeoutMs,
      what: "gamdl",
      onLine: (line) => console.log(line),
    }).catch((error) => {
      throw missingGamdl(error, settings);
    });
    if (code !== 0) throw errorFromOutput(lines, code, mode);
    const files = await audioFiles(directory);
    if (!files.length) throw errorFromOutput(lines.length ? lines : ["gamdl saved no audio file"], code, mode);
    const out = mode.lossless ? await losslessAsFlac(files) : files;
    // gamdl writes owner-only files (0600), and Aurral keeps the mode when it
    // files them, so a media server running as another user couldn't read them.
    for (const { file } of out) await chmod(file, 0o644);
    return out;
  } finally {
    release();
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

async function audioFiles(folder) {
  const found = [];
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    found.push({ file, size: (await stat(file)).size });
  }
  return found;
}

// ---------- Wrapper v2 ----------

async function wrapperJson(url, init = {}) {
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 5_000) });
  } catch (error) {
    throw new Error(`Can't reach Wrapper v2 at ${new URL(url).origin}: ${error.cause?.code ?? error.message}`);
  }
  if (!response.ok) throw new Error(`Wrapper v2 answered HTTP ${response.status} for ${new URL(url).pathname}`);
  return response.json();
}

async function checkWrapper(base) {
  const info = await wrapperJson(`${base}/info`);
  let session = await wrapperJson(`${base}/session`);
  // gamdl restores a cached sign-in the same way before each download.
  if (session?.state === "logged_out") {
    await wrapperJson(`${base}/session/restore`, { method: "POST", timeoutMs: 15_000 }).catch(() => {});
    session = await wrapperJson(`${base}/session`);
  }
  if (session?.state !== "authenticated")
    throw new Error(
      `Wrapper v2 ${info?.version ?? ""} is reachable but not signed in (${session?.state ?? "unknown"}). Sign in once from a shell, see the plugin's README.`,
    );
  return info?.version ?? "unknown";
}

// ---------- playlist import ----------

const PLAYLIST_HELPER = fileURLToPath(new URL("./playlist.py", import.meta.url));
const PLAYLIST_LINK = /^https:\/\/music\.apple\.com\/(?:[a-z]{2}\/playlist\/|(?:[a-z]{2}\/)?library\/playlist\/)/;

async function onPath(command) {
  if (command.includes("/")) return command;
  for (const folder of String(process.env.PATH ?? "").split(":").filter(Boolean)) {
    const file = path.join(folder, command);
    try {
      await access(file, fsConstants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

// The Python that runs gamdl, read from the gamdl script's first lines, so the
// helper can import gamdl from pipx's or a venv's own environment.
async function gamdlPython(settings) {
  const script = await onPath(commandOf(settings));
  if (!script) throw missingGamdl(Object.assign(new Error(""), { missing: true }), settings);
  const head = (await readFile(script)).subarray(0, 4096).toString("utf8");
  // pip writes this two-line launcher when the interpreter path is very long.
  const launcher = head.match(/^'''exec' (['"]?)(\S+?)\1 "\$0" "\$@"/m);
  if (launcher) return launcher[2];
  const shebang = head.startsWith("#!") ? head.slice(2).split("\n")[0].trim().split(/\s+/) : [];
  if (shebang[0] && path.basename(shebang[0]) === "env") return shebang[1] ?? "python3";
  if (shebang[0] && /python/.test(path.basename(shebang[0]))) return shebang[0];
  return "python3";
}

// Sign-in for the helper, through the environment so it never shows in `ps`.
async function helperEnv(mode) {
  if (mode.wrapperUrl) return { GAMDL_WRAPPER_URL: mode.wrapperUrl };
  if (mode.env.GAMDL_RIP_MEDIA_USER_TOKEN) return { GAMDL_MEDIA_USER_TOKEN: mode.env.GAMDL_RIP_MEDIA_USER_TOKEN };
  // No sign-in still works for public and shared playlists.
  const cookies = mode.cookies && (await access(mode.cookies).then(() => true, () => false));
  return cookies ? { GAMDL_COOKIES_PATH: mode.cookies } : {};
}

async function importPlaylist({ settings, dataFolder, url }) {
  const link = String(url ?? "").trim();
  if (!PLAYLIST_LINK.test(link))
    throw new Error("Paste an Apple Music playlist link, like https://music.apple.com/ph/playlist/…/pl.u-…");
  const python = await gamdlPython(settings);
  const { code, lines, stdout } = await runCommand(python, ["-I", PLAYLIST_HELPER, link], {
    env: await helperEnv(modeOf(settings, dataFolder)),
    timeoutMs: 100_000,
    what: "Reading the playlist",
    keepStdout: true,
    onLine: (line) => console.log(line),
  }).catch((error) => {
    if (error.missing) throw new Error(`Can't run "${python}", the Python gamdl uses. Set "gamdl command" to gamdl's full path.`);
    throw error;
  });
  const reason = lines.at(-1) ?? `exit code ${code}`;
  if (code !== 0) {
    if (/No module named '?gamdl/.test(lines.join(" ")))
      throw new Error(`"${python}" can't load gamdl. Set "gamdl command" to gamdl's full path.`);
    throw new Error(`Couldn't read the playlist: ${reason.slice(0, 400)}`);
  }
  let playlist;
  try {
    playlist = JSON.parse(stdout.trim().split("\n").at(-1));
  } catch {
    throw new Error(`Couldn't read the playlist: the helper gave no answer (${reason.slice(0, 200)})`);
  }
  console.log(`Read "${playlist.name}" with ${playlist.tracks?.length ?? 0} songs`);
  return playlist;
}

// ---------- plugin ----------

export default {
  async test({ settings, dataFolder }) {
    const storefront = storefrontOf(settings);
    const mode = modeOf(settings, dataFolder);
    await checkAuth(mode);
    const { code, lines } = await runCommand(commandOf(settings), ["--version"], { timeoutMs: 10_000 }).catch(
      (error) => {
        throw missingGamdl(error, settings);
      },
    );
    const version = lines.join(" ").match(/\d+\.\d+\.\d+/)?.[0];
    if (code !== 0 || !version) throw new Error(`"${commandOf(settings)} --version" didn't work: ${lines.at(-1) ?? `exit code ${code}`}`);
    if (Number(version.split(".")[0]) < 4) throw new Error(`gamdl ${version} is too old. This plugin needs gamdl 4 or newer.`);

    let lossless = "";
    if (mode.lossless) {
      const wrapperVersion = await checkWrapper(mode.wrapperUrl);
      await runCommand("ffmpeg", ["-version"], { timeoutMs: 10_000 }).catch((error) => {
        throw missingFfmpeg(error);
      });
      lossless = ` Wrapper v2 ${wrapperVersion} is signed in, so downloads are lossless (${settings.hires === true ? "up to hi-res" : "up to 48 kHz"}) and saved as FLAC.`;
    }

    const results = await itunesSearch({ term: "piano", entity: "song", country: storefront, limit: "1" });
    if (!results.length) throw new Error(`Apple Music search found nothing in the ${storefront.toUpperCase()} storefront`);
    return {
      message: `gamdl ${version} is ready and Apple Music search works (${storefront.toUpperCase()}).${lossless || " Your sign-in is checked on the first download."}`,
    };
  },

  downloadSource: {
    async search({ settings, dataFolder, track, upgrade }) {
      const mode = modeOf(settings, dataFolder);
      if (!worthUpgrading(upgrade, mode)) return [];
      const term = searchTerm(track.artist, track.title);
      if (!term) return [];
      const storefront = storefrontOf(settings);
      const songs = async (term) =>
        cleanLast(await itunesSearch({ term, entity: "song", country: storefront }), "trackExplicitness")
          .map((item) => trackResult(item, storefront, mode))
          .filter(Boolean);
      const results = await songs(term);
      const fallback = track.artist ? searchTerm(track.artist, track.album) : "";
      if (!fallback || fallback === term || isClose(results, track.artist, track.title)) return results;
      console.log(`Nothing close to "${track.title}"; searching "${fallback}"`);
      return mergeResults(results, await songs(fallback));
    },

    async download({ settings, dataFolder, result, directory }) {
      const files = await rip({ settings, dataFolder, directory, url: result.data?.url, deadlineMs: TRACK_DEADLINE_MS });
      const largest = files.reduce((best, file) => (file.size > best.size ? file : best));
      return { path: path.relative(directory, largest.file) };
    },

    async searchAlbum({ settings, dataFolder, album, upgrade }) {
      const mode = modeOf(settings, dataFolder);
      if (!worthUpgrading(upgrade, mode)) return [];
      const term = searchTerm(album.artist, album.title);
      if (!term) return [];
      const storefront = storefrontOf(settings);
      const albums = async (term) =>
        cleanLast(await itunesSearch({ term, entity: "album", country: storefront }), "collectionExplicitness")
          .map((item) => albumResult(item, storefront, mode))
          .filter(Boolean);
      const results = await albums(term);
      const fallback = searchTerm(album.artist);
      if (!fallback || fallback === term || isClose(results, album.artist, album.title))
        return streamableAlbums(results, storefront);
      console.log(`No album close to "${album.title}"; listing albums by "${fallback}"`);
      return streamableAlbums(mergeResults(results, await albums(fallback)), storefront);
    },

    async downloadAlbum({ settings, dataFolder, result, directory }) {
      await rip({ settings, dataFolder, directory, url: result.data?.url, deadlineMs: ALBUM_DEADLINE_MS });
    },
  },

  importList: {
    fetch: importPlaylist,
  },
};
