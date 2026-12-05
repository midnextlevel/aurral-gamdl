// Aurral plugin: Apple Music downloads through gamdl (https://github.com/glomatico/gamdl).
// Search uses Apple Music's catalog API, with Apple's public iTunes Search API as
// a fallback. Downloads run `gamdl rip` into the empty staging folder Aurral
// hands us, and Aurral checks and files the result.
//
// Two modes:
// - Token or cookies: 256 kbps AAC (.m4a).
// - Wrapper v2: lossless ALAC, repackaged as FLAC because Aurral only rates
//   lossless audio when it is FLAC. The conversion is lossless and keeps tags
//   and cover art.
//
// Playlist import reads Apple Music's API directly and works without gamdl.

import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const ITUNES_TIMEOUT_MS = 15_000;
// Aurral stops a search after 60 seconds. Everything one search call does
// (catalog, iTunes fallback, a second search for typos) fits in this budget.
const SEARCH_BUDGET_MS = 50_000;
// Left for the iTunes fallback when the catalog part fails.
const ITUNES_RESERVE_MS = 20_000;
// A second (typo) search only starts with at least this much time left.
const SECOND_SEARCH_MIN_MS = 15_000;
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

function mergeResults(first, second, idOf = (result) => result.id) {
  const seen = new Set(first.map(idOf));
  return [...first, ...second.filter((result) => !seen.has(idOf(result)))].slice(0, 50);
}

// ---------- iTunes search ----------

let nextSearchAt = 0;

async function itunesSearch(params, url = SEARCH_URL, deadline = Date.now() + MAX_SEARCH_WAIT_MS + ITUNES_TIMEOUT_MS) {
  const now = Date.now();
  const at = Math.max(now, nextSearchAt);
  // Wait for a turn only if the search can still finish in time.
  if (at - now > Math.min(MAX_SEARCH_WAIT_MS, deadline - now - 5_000))
    throw new Error("Apple Music search is busy (about 20 searches a minute). Try again shortly.");
  nextSearchAt = at + SEARCH_GAP_MS;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));

  const query = new URLSearchParams({ media: "music", limit: String(SEARCH_LIMIT), ...params });
  const timeoutMs = Math.min(ITUNES_TIMEOUT_MS, deadline - Date.now());
  const response = await fetch(`${url}?${query}`, { signal: AbortSignal.timeout(timeoutMs) });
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
async function streamableAlbums(results, storefront, deadline) {
  if (!results.length) return results;
  const ids = results.map((result) => result.id);
  let items;
  try {
    items = await itunesSearch({ id: ids.join(","), entity: "song", country: storefront, limit: "200" }, LOOKUP_URL, deadline);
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

// ---------- Apple Music catalog search ----------
// Since September 2025, iTunes Search silently leaves out explicit songs and
// albums, even with explicit=Yes (Apple developer forums, thread 802700). So an
// album with explicit tracks wasn't found, and its explicit songs weren't
// either. Apple Music's own catalog API, which its website uses, isn't
// affected, so searches go there first, with the web player's public token
// (see playlist import). iTunes Search stays as the fallback: after a catalog
// failure it's used for a while before the catalog is tried again.

const CATALOG_SEARCH_LIMIT = 25;
const CATALOG_GAP_MS = 200;
const CATALOG_RETRY_MS = 10 * 60_000;
// Each step of a catalog search has its own time: reading the web player's
// token (only when there's no saved one), waiting for a turn, and the request,
// which starts counting only when it's sent.
const TOKEN_DISCOVERY_MS = 10_000;
const MAX_CATALOG_WAIT_MS = 10_000;
const CATALOG_REQUEST_MS = 10_000;
let nextCatalogAt = 0;
let catalogDownUntil = 0;
let catalogDownReason = "";

const explicitness = (rating) => (rating === "explicit" ? "explicit" : rating === "clean" ? "cleaned" : "notExplicit");

// Catalog answers in the shape iTunes Search uses, so the rest is shared.
// Only items with playParams play in Apple Music; the rest are iTunes
// purchase-only editions.
function fromCatalog(item) {
  const attributes = item?.attributes ?? {};
  if (typeof item?.id !== "string" || !/^\d+$/.test(item.id)) return null;
  if (item.type === "songs")
    return {
      wrapperType: "track",
      kind: "song",
      trackId: item.id,
      trackName: attributes.name,
      artistName: attributes.artistName,
      collectionName: attributes.albumName,
      trackTimeMillis: attributes.durationInMillis,
      trackExplicitness: explicitness(attributes.contentRating),
      isStreamable: Boolean(attributes.playParams),
    };
  if (item.type === "albums")
    return {
      wrapperType: "collection",
      collectionType: "Album",
      isCompilation: attributes.isCompilation === true,
      collectionId: item.id,
      collectionName: attributes.name,
      artistName: attributes.artistName,
      trackCount: attributes.trackCount,
      releaseDate: attributes.releaseDate,
      collectionExplicitness: explicitness(attributes.contentRating),
      isStreamable: Boolean(attributes.playParams),
    };
  return null;
}

// Too many searches queued at once: a busy source, not a broken catalog.
class SearchBusy extends Error {}

// `deadline` is when the catalog part of the search has to be done.
async function catalogSearch(term, entity, storefront, dataFolder, deadline) {
  const within = (ms) => Math.min(Date.now() + ms, deadline);
  const developerToken = await webTokenOf(dataFolder, { deadline: within(TOKEN_DISCOVERY_MS) });
  const wait = Math.max(0, nextCatalogAt - Date.now());
  if (wait > Math.min(MAX_CATALOG_WAIT_MS, deadline - Date.now() - 2_000))
    throw new SearchBusy("Apple Music search is busy. Try again shortly.");
  nextCatalogAt = Math.max(Date.now(), nextCatalogAt) + CATALOG_GAP_MS;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  const type = entity === "album" ? "albums" : "songs";
  const session = { auth: {}, dataFolder, deadline: within(CATALOG_REQUEST_MS), developerToken };
  const body = await appleApi(session, `/v1/catalog/${storefront}/search`, {
    term,
    types: type,
    limit: String(CATALOG_SEARCH_LIMIT),
  });
  // Apple leaves a type out of "results" when nothing matched.
  const data = body.results?.[type]?.data ?? [];
  if (!Array.isArray(data)) throw new Error("Apple Music's search answer had no result list");
  return data.map(fromCatalog).filter(Boolean);
}

// One search: Apple Music's catalog, or iTunes Search while the catalog fails.
// The catalog part leaves time for the iTunes fallback when there's room, and
// always gets up to one request's worth.
async function appleSearch({ term, entity, storefront, dataFolder, deadline, retryCatalog = false }) {
  if (retryCatalog || Date.now() >= catalogDownUntil) {
    const catalogBy = Math.max(deadline - ITUNES_RESERVE_MS, Math.min(deadline, Date.now() + CATALOG_REQUEST_MS));
    try {
      const items = await catalogSearch(term, entity, storefront, dataFolder, catalogBy);
      catalogDownUntil = 0;
      console.log(`Apple Music search for "${term}" (${entity}s): ${items.length} result(s)`);
      return { items, catalog: true };
    } catch (error) {
      if (error instanceof SearchBusy) throw error;
      catalogDownUntil = Date.now() + CATALOG_RETRY_MS;
      catalogDownReason = error.message;
      console.log(
        `Apple Music's catalog search failed (${error.message}). Using iTunes Search for the next 10 minutes, which leaves out explicit songs and albums.`,
      );
    }
  }
  const items = await itunesSearch({ term, entity, country: storefront }, SEARCH_URL, deadline);
  console.log(`iTunes search for "${term}" (${entity}s): ${items.length} result(s)`);
  return { items, catalog: false, reason: catalogDownReason };
}

// Catalog albums say themselves whether they stream; drop the ones that don't.
// (iTunes results carry no flag, so this keeps them all.)
function streamableCatalogAlbums(pairs) {
  const dropped = pairs.filter(({ item }) => item.isStreamable === false).map(({ result }) => result);
  if (dropped.length)
    console.log(`Skipping ${dropped.length} album(s) Apple Music can't stream: ${dropped.map((r) => `"${r.title}" (${r.id})`).join(", ")}`);
  return pairs.filter(({ item }) => item.isStreamable !== false).map(({ result }) => result);
}

// Compilations are albums too (a soundtrack, say), but a search for one
// artist's album also lists many unrelated compilations, and Aurral tries only
// the first few results. Compilations whose title isn't close to the wanted
// one go after the rest.
// Related: a close title, or one holding the whole wanted title, as with
// "… (Original Motion Picture Soundtrack)".
function relatedTitle(found, wanted) {
  const a = normalize(found);
  const b = normalize(wanted);
  return similarity(a, b) >= CLOSE_TITLE || (b.length >= 4 && a.includes(b));
}
const unrelatedCompilation = ({ item, result }, title) =>
  (item.isCompilation === true || item.collectionType === "Compilation") && !relatedTitle(result.title, title);
const unrelatedCompilationsLast = (pairs, title) =>
  [...pairs].sort((a, b) => unrelatedCompilation(a, title) - unrelatedCompilation(b, title));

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
  // iTunes Search calls compilations "Compilation"; the catalog flags them.
  if (item?.wrapperType !== "collection" || !["Album", "Compilation"].includes(item.collectionType)) return null;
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
//
// Playlists are read straight from Apple Music's API, the way Apple's website
// and gamdl read them, so importing works without gamdl. The API wants the web
// player's public token, which the plugin reads from the website's own script
// and keeps until it expires. Only library playlists need the user's
// media-user-token: from the setting, the cookies file, or Wrapper v2.
//
// If reading the website or the API fails in an unexpected way and gamdl is
// installed, the plugin asks gamdl's own code instead (playlist.py).

const APPLE_MUSIC_WEB = "https://music.apple.com";
const APPLE_MUSIC_API = "https://amp-api.music.apple.com";
// gamdl's patterns for the web player's script and the token inside it.
const WEB_SCRIPT = /\/((?:assets\/)?index[~-][^/"\s]+\.js)/;
const WEB_TOKEN = /"(eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"/;
const WEB_TOKEN_FILE = "apple-web-token.json";
const WEB_TOKEN_MARGIN_MS = 24 * 3600_000;
// gamdl's link pattern, for playlists only.
const PLAYLIST_URL = new RegExp(
  String.raw`^https://(?:classical\.)?music\.apple\.com(?:` +
    String.raw`/(?<storefront>[a-z]{2})/playlist(?:/[^\s/?#]+)?/(?<id>pl\.[0-9a-z]{32}|pl\.u-[a-zA-Z0-9]+)` +
    String.raw`|(?:/[a-z]{2})?/library/playlist/(?<libraryId>[pli]\.[a-zA-Z0-9]+)` +
    String.raw`)/?(?:\?[^#]*)?(?:#.*)?$`,
);
const MAX_TRACKS = 5000;
const TRACKS_PAGE = 100;
// Aurral gives an import 2 minutes; leave room to answer.
const IMPORT_BUDGET_MS = 105_000;
const PLAYLIST_HELPER = fileURLToPath(new URL("./playlist.py", import.meta.url));

// A definite answer from Apple Music, like "no such playlist" or a refused
// sign-in. Asking gamdl would get the same answer, so these aren't retried.
class AppleMusicAnswer extends Error {}

function playlistLink(url) {
  const match = PLAYLIST_URL.exec(url);
  if (!match) return null;
  const { storefront, id, libraryId } = match.groups;
  return libraryId ? { library: true, id: libraryId } : { library: false, id, storefront };
}

async function gamdlInstalled(settings) {
  const command = commandOf(settings);
  if (!command.includes("/")) return onPath(command);
  return access(command, fsConstants.X_OK).then(
    () => command,
    () => null,
  );
}

async function onPath(command) {
  for (const folder of String(process.env.PATH ?? "").split(":").filter(Boolean)) {
    const file = path.join(folder, command);
    try {
      await access(file, fsConstants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

// ----- the web player's token -----

let webToken = null; // { value, expiresAt }

function tokenExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

const usable = (entry) => Boolean(entry && entry.expiresAt - Date.now() > WEB_TOKEN_MARGIN_MS);

async function webText(url, deadline) {
  const left = Math.min(20_000, deadline - Date.now());
  if (left <= 0) throw new Error(`Ran out of time reading ${new URL(url).host}`);
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(left) });
  } catch (error) {
    throw new Error(`Can't reach ${new URL(url).host}: ${error.cause?.code ?? error.message}`);
  }
  if (!response.ok) throw new Error(`${new URL(url).host} answered HTTP ${response.status}`);
  return response.text();
}

async function discoverWebToken(deadline) {
  const home = await webText(APPLE_MUSIC_WEB, deadline);
  const script = WEB_SCRIPT.exec(home)?.[1];
  if (!script) throw new Error("Couldn't find the web player's script on music.apple.com");
  const token = WEB_TOKEN.exec(await webText(new URL(script, `${APPLE_MUSIC_WEB}/`).href, deadline))?.[1];
  if (!token) throw new Error("Couldn't find the web player's token on music.apple.com");
  return token;
}

// The token is public (every visitor's browser gets it), so it's kept in the
// plugin's data folder and reused until a day before it expires.
// `deadline` bounds reading a new token from the website (both requests).
async function webTokenOf(dataFolder, { renew = false, deadline = Date.now() + 40_000 } = {}) {
  const file = path.join(dataFolder, WEB_TOKEN_FILE);
  if (!renew) {
    if (usable(webToken)) return webToken.value;
    const saved = await readFile(file, "utf8").then(JSON.parse, () => null);
    const entry = typeof saved?.value === "string" ? { value: saved.value, expiresAt: tokenExpiry(saved.value) } : null;
    if (usable(entry)) {
      webToken = entry;
      return entry.value;
    }
  }
  const value = await discoverWebToken(deadline);
  // A token without an expiry date is used for a day, then read again.
  webToken = { value, expiresAt: tokenExpiry(value) || Date.now() + 2 * WEB_TOKEN_MARGIN_MS };
  await mkdir(dataFolder, { recursive: true })
    .then(() => writeFile(file, JSON.stringify({ value }), { mode: 0o600 }))
    .catch((error) => console.log(`Couldn't save Apple Music's web token: ${error.message}`));
  return value;
}

// ----- sign-in -----

// The media-user-token cookie from a Netscape cookies.txt, if there is one.
async function cookieToken(file) {
  const content = await readFile(file, "utf8").catch(() => null);
  for (const raw of content?.split(/\r?\n/) ?? []) {
    const line = raw.startsWith("#HttpOnly_") ? raw.slice("#HttpOnly_".length) : raw;
    if (!line || line.startsWith("#")) continue;
    const [domain, , , , , name, value] = line.split("\t");
    if (name === "media-user-token" && domain?.replace(/^\./, "").toLowerCase() === "music.apple.com" && value?.trim())
      return value.trim();
  }
  return null;
}

async function importAuth(mode) {
  if (mode.wrapperUrl) {
    const credentials = await wrapperJson(`${mode.wrapperUrl}/session/credentials`, { timeoutMs: 15_000 }).catch(
      (error) => {
        throw new AppleMusicAnswer(`${error.message}. Is Wrapper v2 running and signed in?`);
      },
    );
    const { dev_token: developerToken, music_user_token: mediaUserToken } = credentials ?? {};
    if (typeof developerToken !== "string" || !developerToken || typeof mediaUserToken !== "string" || !mediaUserToken)
      throw new AppleMusicAnswer("Wrapper v2 isn't signed in. Sign in once from a shell, see the lossless guide.");
    return { developerToken, mediaUserToken };
  }
  if (mode.env.GAMDL_RIP_MEDIA_USER_TOKEN) return { mediaUserToken: mode.env.GAMDL_RIP_MEDIA_USER_TOKEN };
  const fromCookies = mode.cookies ? await cookieToken(mode.cookies) : null;
  return fromCookies ? { mediaUserToken: fromCookies } : {};
}

// ----- Apple Music's API -----

async function appleApi(session, where, params = {}, { notFound, emptyIfMissing = false } = {}) {
  const url = new URL(where, `${APPLE_MUSIC_API}/`);
  // Next-page links come from Apple; the tokens only ever go to Apple's API.
  if (url.origin !== APPLE_MUSIC_API) throw new Error("Apple Music's answer pointed to another site");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 1; ; attempt++) {
    const left = session.deadline - Date.now();
    if (left <= 0) throw new AppleMusicAnswer("Apple Music took too long to answer. Try again later.");
    const headers = { authorization: `Bearer ${session.developerToken}`, origin: APPLE_MUSIC_WEB };
    if (session.auth.mediaUserToken) headers.cookie = `media-user-token=${session.auth.mediaUserToken}`;
    let response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(Math.min(20_000, left)) });
    } catch (error) {
      throw new Error(`Can't reach Apple Music: ${error.cause?.code ?? error.message}`);
    }
    const { status } = response;
    if (status === 401 && !session.auth.developerToken && !session.renewed) {
      // Apple may have replaced the saved web token. Read a new one, once.
      session.renewed = true;
      session.developerToken = await webTokenOf(session.dataFolder, { renew: true, deadline: session.deadline });
      continue;
    }
    if ((status === 429 || status >= 500) && attempt < 3) {
      const seconds = Number(response.headers.get("retry-after"));
      const waitMs = Math.min(20, Number.isFinite(seconds) && seconds > 0 ? seconds : 2 * attempt) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, Math.max(0, left - 1000))));
      continue;
    }
    if (status === 404) {
      if (emptyIfMissing) return null;
      throw new AppleMusicAnswer(notFound ?? "Apple Music found nothing at that link");
    }
    if ((status === 401 || status === 403) && session.auth.mediaUserToken)
      throw new AppleMusicAnswer(
        session.auth.developerToken
          ? "Apple Music refused Wrapper v2's sign-in. Sign in to Wrapper v2 again."
          : "Apple Music refused your sign-in. Copy a new Media User Token from music.apple.com.",
      );
    if (status === 429) throw new AppleMusicAnswer("Apple Music is limiting requests. Try again in a few minutes.");
    if (!response.ok) throw new Error(`Apple Music answered HTTP ${status}`);
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== "object" || body.errors) throw new Error("Apple Music sent an answer the plugin couldn't read");
    return body;
  }
}

const clean = (value, limit = 500) => (typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : null);

// Playlists can hold music videos too; Aurral imports songs.
function playlistTrack(item) {
  if (item?.type !== "songs" && item?.type !== "library-songs") return null;
  const attributes = item.attributes ?? {};
  const artist = clean(attributes.artistName);
  const title = clean(attributes.name);
  if (!artist || !title) return null;
  const duration = attributes.durationInMillis;
  return {
    artist,
    title,
    album: clean(attributes.albumName),
    durationMs: Number.isInteger(duration) && duration >= 0 ? duration : null,
  };
}

function playlistArtwork(attributes) {
  const url = attributes.artwork?.url;
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  return url.replaceAll("{w}", "600").replaceAll("{h}", "600").replaceAll("{c}", "bb").replaceAll("{f}", "jpg");
}

async function readPlaylist(link, mode, dataFolder, deadline) {
  // Catalog playlists (Apple's, and shared ones) are public: no sign-in is
  // sent, so an expired token or a busy Wrapper v2 can't get in the way.
  const auth = link.library ? await importAuth(mode) : {};
  if (link.library && !auth.mediaUserToken)
    throw new AppleMusicAnswer(
      "Playlists in your library that you haven't shared need a Media User Token, a cookies file or Wrapper v2. Shared playlist links work without one.",
    );
  const session = { auth, dataFolder, deadline, developerToken: auth.developerToken ?? (await webTokenOf(dataFolder, { deadline })) };
  // A catalog link names its storefront; a library playlist is the account's.
  const base = link.library
    ? `/v1/me/library/playlists/${link.id}`
    : `/v1/catalog/${link.storefront}/playlists/${link.id}`;
  const head = await appleApi(
    session,
    base,
    link.library
      ? { include: "tracks", "limit[tracks]": "1", extend: "extendedAssetUrls" }
      : { "limit[tracks]": "1", extend: "extendedAssetUrls" },
    {
      notFound: link.library
        ? "That playlist isn't in your library. Check that the token or cookies belong to the account that has it."
        : `Apple Music has no playlist at that link in the ${link.storefront.toUpperCase()} storefront. Check that it opens in a browser.`,
    },
  );
  const attributes = (Array.isArray(head.data) && head.data[0]?.attributes) || {};
  const tracks = [];
  const seen = new Set();
  // Apple answers 404 for the tracks of an empty playlist.
  let page = await appleApi(session, `${base}/tracks`, { limit: String(TRACKS_PAGE) }, { emptyIfMissing: true });
  while (page) {
    if (!Array.isArray(page.data)) throw new Error("Apple Music's answer had no track list");
    for (const item of page.data) {
      const track = playlistTrack(item);
      if (track) tracks.push(track);
      if (tracks.length >= MAX_TRACKS) break;
    }
    if (tracks.length >= MAX_TRACKS || page.next == null) break;
    if (typeof page.next !== "string" || !page.next || seen.has(page.next))
      throw new Error("Apple Music's answer had a broken next-page link");
    seen.add(page.next);
    page = await appleApi(session, page.next);
  }
  return { name: clean(attributes.name, 200) ?? "Apple Music playlist", artworkUrl: playlistArtwork(attributes), tracks };
}

// ----- gamdl's own code, as a fallback -----

// The Python that runs gamdl, read from the gamdl script's first lines, so the
// helper can import gamdl from pipx's or a venv's own environment.
async function gamdlPython(script) {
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

async function readWithGamdl({ script, mode, link, deadline }) {
  const python = await gamdlPython(script);
  const { code, lines, stdout } = await runCommand(python, ["-I", PLAYLIST_HELPER, link], {
    env: await helperEnv(mode),
    timeoutMs: Math.max(15_000, deadline - Date.now()),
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
    throw new Error(reason.slice(0, 400));
  }
  try {
    return JSON.parse(stdout.trim().split("\n").at(-1));
  } catch {
    throw new Error(`the helper gave no answer (${reason.slice(0, 200)})`);
  }
}

// ----- search helpers -----

// The second search for typos is a bonus: it runs only with time to spare,
// and if it fails, the first search's results still count.
async function secondSearch(note, deadline, run) {
  if (deadline - Date.now() < SECOND_SEARCH_MIN_MS) {
    console.log(`${note.split(";")[0]}, but there's no time left for a second search`);
    return [];
  }
  console.log(note);
  try {
    return await run();
  } catch (error) {
    console.log(`The second search failed (${error.message}); keeping the first results`);
    return [];
  }
}

// ----- without gamdl -----

// Downloads need gamdl; playlist import doesn't. Fail a search early with a
// clear reason, so Aurral moves on to the next source.
async function requireGamdl(settings) {
  if (await gamdlInstalled(settings)) return;
  throw new Error(
    `Can't find "${commandOf(settings)}", so Apple Music can't download. Install gamdl (or set "gamdl command" to its full path), or, if you only import playlists, turn off "Tracks and albums" under Adds on this plugin's page.`,
  );
}

// Test without gamdl: only playlist import can work, so check what it needs.
async function playlistOnlyTest(mode, dataFolder) {
  const auth = await importAuth(mode);
  let developerToken = auth.developerToken;
  if (!developerToken)
    developerToken = await webTokenOf(dataFolder).catch((error) => {
      throw new Error(`Playlist import can't read music.apple.com: ${error.message}`);
    });
  let scope = "public and shared playlists. Add a Media User Token to import unshared playlists from your library too";
  if (auth.mediaUserToken) {
    const session = { auth, dataFolder, developerToken, deadline: Date.now() + 30_000 };
    await appleApi(session, "/v1/me/account", { meta: "subscription" });
    scope = "public, shared and library playlists. Your sign-in works";
  }
  return `gamdl isn't installed, so this plugin only imports Apple Music playlists: ${scope}. To download from Apple Music too, install gamdl. Otherwise, turn off "Tracks and albums" under Adds.`;
}

async function importPlaylist({ settings, dataFolder, url }) {
  const deadline = Date.now() + IMPORT_BUDGET_MS;
  const text = String(url ?? "").trim();
  const link = playlistLink(text);
  if (!link) throw new Error("Paste an Apple Music playlist link, like https://music.apple.com/ph/playlist/…/pl.u-…");
  const mode = modeOf(settings, dataFolder);
  let playlist;
  try {
    playlist = await readPlaylist(link, mode, dataFolder, deadline);
  } catch (error) {
    const script = error instanceof AppleMusicAnswer ? null : await gamdlInstalled(settings);
    if (!script) throw new Error(`Couldn't read the playlist: ${error.message}`);
    console.log(`Couldn't read the playlist directly (${error.message}). Asking gamdl instead.`);
    try {
      playlist = await readWithGamdl({ script, mode, link: text, deadline });
    } catch (fallbackError) {
      throw new Error(`Couldn't read the playlist: ${error.message}. gamdl couldn't either: ${fallbackError.message}`);
    }
  }
  console.log(`Read "${playlist.name}" with ${playlist.tracks?.length ?? 0} songs`);
  return playlist;
}

// ---------- plugin ----------

export default {
  async test({ settings, dataFolder }) {
    const storefront = storefrontOf(settings);
    const mode = modeOf(settings, dataFolder);
    if (!(await gamdlInstalled(settings))) return { message: await playlistOnlyTest(mode, dataFolder) };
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

    const search = await appleSearch({
      term: "piano",
      entity: "song",
      storefront,
      dataFolder,
      deadline: Date.now() + SEARCH_BUDGET_MS,
      retryCatalog: true,
    });
    if (!search.items.length) throw new Error(`Apple Music search found nothing in the ${storefront.toUpperCase()} storefront`);
    const how = search.catalog
      ? ""
      : `, but only through iTunes Search, which leaves out explicit songs and albums (Apple Music's catalog search failed: ${search.reason})`;
    return {
      message: `gamdl ${version} is ready and Apple Music search works (${storefront.toUpperCase()})${how}.${lossless || " Your sign-in is checked on the first download."}`,
    };
  },

  downloadSource: {
    async search({ settings, dataFolder, track, upgrade }) {
      const mode = modeOf(settings, dataFolder);
      if (!worthUpgrading(upgrade, mode)) return [];
      await requireGamdl(settings);
      const term = searchTerm(track.artist, track.title);
      if (!term) return [];
      const storefront = storefrontOf(settings);
      const deadline = Date.now() + SEARCH_BUDGET_MS;
      const songs = async (term) =>
        cleanLast((await appleSearch({ term, entity: "song", storefront, dataFolder, deadline })).items, "trackExplicitness")
          .map((item) => trackResult(item, storefront, mode))
          .filter(Boolean);
      const results = await songs(term);
      const fallback = track.artist ? searchTerm(track.artist, track.album) : "";
      if (!fallback || fallback === term || isClose(results, track.artist, track.title)) return results;
      const more = await secondSearch(`Nothing close to "${track.title}"; searching "${fallback}"`, deadline, () => songs(fallback));
      return mergeResults(results, more);
    },

    async download({ settings, dataFolder, result, directory }) {
      const files = await rip({ settings, dataFolder, directory, url: result.data?.url, deadlineMs: TRACK_DEADLINE_MS });
      const largest = files.reduce((best, file) => (file.size > best.size ? file : best));
      return { path: path.relative(directory, largest.file) };
    },

    async searchAlbum({ settings, dataFolder, album, upgrade }) {
      const mode = modeOf(settings, dataFolder);
      if (!worthUpgrading(upgrade, mode)) return [];
      await requireGamdl(settings);
      const term = searchTerm(album.artist, album.title);
      if (!term) return [];
      const storefront = storefrontOf(settings);
      // Catalog results say whether an album streams; iTunes results need a
      // lookup. Closeness is judged before either check, as before.
      let usedItunes = false;
      const deadline = Date.now() + SEARCH_BUDGET_MS;
      const albums = async (term) => {
        const { items, catalog } = await appleSearch({ term, entity: "album", storefront, dataFolder, deadline });
        if (!catalog) usedItunes = true;
        return cleanLast(items, "collectionExplicitness")
          .map((item) => ({ item, result: albumResult(item, storefront, mode) }))
          .filter(({ result }) => result);
      };
      const pairs = await albums(term);
      const fallback = searchTerm(album.artist);
      const close =
        !fallback || fallback === term || isClose(pairs.map(({ result }) => result), album.artist, album.title);
      const all = close
        ? pairs
        : mergeResults(
            pairs,
            await secondSearch(`No album close to "${album.title}"; listing albums by "${fallback}"`, deadline, () => albums(fallback)),
            ({ result }) => result.id,
          );
      const found = streamableCatalogAlbums(unrelatedCompilationsLast(all, album.title));
      return usedItunes ? streamableAlbums(found, storefront, deadline) : found;
    },

    async downloadAlbum({ settings, dataFolder, result, directory }) {
      await rip({ settings, dataFolder, directory, url: result.data?.url, deadlineMs: ALBUM_DEADLINE_MS });
    },
  },

  importList: {
    fetch: importPlaylist,
  },
};
