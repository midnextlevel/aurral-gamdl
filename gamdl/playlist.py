"""Print an Apple Music playlist as JSON, for the Aurral gamdl plugin.

Run it with the Python that has gamdl installed:

    python -I playlist.py <playlist link>

Sign-in comes from the environment, first match wins: GAMDL_WRAPPER_URL,
GAMDL_MEDIA_USER_TOKEN, GAMDL_COOKIES_PATH. Public and shared playlists also
work without any. Your own library playlists need one of them.
"""

import asyncio
import json
import os
import sys
from contextlib import AsyncExitStack

from gamdl.api import AppleMusicApi, WrapperApi
from gamdl.media import AppleMusicUrlInfo

MAX_TRACKS = 5000
ARTWORK = {"{w}": "600", "{h}": "600", "{c}": "bb", "{f}": "jpg"}


def text(value, limit=500):
    return value.strip()[:limit] if isinstance(value, str) and value.strip() else None


def track_of(item):
    # Playlists can hold music videos too; Aurral imports songs.
    if item.get("type") not in ("songs", "library-songs"):
        return None
    attributes = item.get("attributes") or {}
    artist, title = text(attributes.get("artistName")), text(attributes.get("name"))
    if not artist or not title:
        return None
    duration = attributes.get("durationInMillis")
    return {
        "artist": artist,
        "title": title,
        "album": text(attributes.get("albumName")),
        "durationMs": duration if isinstance(duration, int) and duration >= 0 else None,
    }


def artwork_of(attributes):
    url = (attributes.get("artwork") or {}).get("url")
    if not isinstance(url, str) or not url.startswith("https://"):
        return None
    for placeholder, value in ARTWORK.items():
        url = url.replace(placeholder, value)
    return url


async def read_playlist(api, info):
    playlist_id, library = info.media_id, info.is_library
    page = await (
        api.get_library_playlist(playlist_id, include="tracks", limit=1)
        if library
        else api.get_playlist(playlist_id, limit_tracks=1)
    )
    attributes = ((page.get("data") or [{}])[0] or {}).get("attributes") or {}
    tracks = []
    async for item in api.iter_playlist_tracks(playlist_id, is_library=library):
        track = track_of(item)
        if track:
            tracks.append(track)
        if len(tracks) >= MAX_TRACKS:
            break
    return {
        "name": text(attributes.get("name"), 200) or "Apple Music playlist",
        "artworkUrl": artwork_of(attributes),
        "tracks": tracks,
    }


async def open_api(stack, storefront, signed_in_only):
    wrapper_url = os.environ.get("GAMDL_WRAPPER_URL")
    token = os.environ.get("GAMDL_MEDIA_USER_TOKEN")
    cookies = os.environ.get("GAMDL_COOKIES_PATH")
    if wrapper_url:
        wrapper = await stack.enter_async_context(await WrapperApi.create(base_url=wrapper_url))
        api = await AppleMusicApi.from_wrapper(wrapper, storefront=storefront)
    elif token:
        api = await AppleMusicApi.create(media_user_token=token, storefront=storefront)
    elif cookies and os.path.isfile(cookies):
        api = await AppleMusicApi.from_cookies(cookies, storefront=storefront)
    elif signed_in_only:
        raise SystemExit("Your own library playlists need a Media User Token, cookies or Wrapper v2")
    else:
        api = await AppleMusicApi.create(storefront=storefront)
    return await stack.enter_async_context(api)


async def main(url):
    info = AppleMusicUrlInfo.parse(url)
    if info.kind != "playlist" or not info.media_id:
        raise SystemExit("That link isn't an Apple Music playlist")
    async with AsyncExitStack() as stack:
        # A catalog link names its storefront; a library playlist uses the account's.
        api = await open_api(stack, None if info.is_library else info.storefront, info.is_library)
        result = await read_playlist(api, info)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        asyncio.run(main(sys.argv[1]))
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001 - reported to Aurral as one line
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
