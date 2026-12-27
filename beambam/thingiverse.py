"""beambam.thingiverse — list a Thingiverse thing's files and fetch one, for "Import from Thingiverse".

A page on beambam.boo cannot read Thingiverse itself: its API sends no CORS headers for other sites, and the file
CDN (`cdn.thingiverse.com`, behind Cloudflare) refuses requests that do not look like they come from a browser on
thingiverse.com. So the daemon fetches, with the user's own Thingiverse app token, through Thingiverse's official
API (https://www.thingiverse.com/developers):

    GET https://api.thingiverse.com/things/{id}         name, creator, licence, thumbnail
    GET https://api.thingiverse.com/things/{id}/files   id, name, size, thumbnail, direct_url / download_url

The token is the user's ("App Token" of an app made at https://www.thingiverse.com/apps/create), from, in order:
the daemon's `--thingiverse-token`, `$BEAMBAM_THINGIVERSE_TOKEN`, or the same key in `<config dir>/.env` (beambam
loads `BEAMBAM_*` keys from there at import, `beambam.paths.load_env_files`). It is sent only to
`api.thingiverse.com`, never logged and never returned.

Safety: every URL this module opens, including each redirect hop, must be https on one of `ALLOWED_HOSTS`
(no SSRF through a crafted file list or redirect). The page never names a URL: it names a thing and a file id,
and the download URL comes from Thingiverse's own file list. Downloads stop at `MAX_DOWNLOAD` bytes.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from email.message import Message
from typing import Any, Callable, Protocol

API_BASE = "https://api.thingiverse.com"
# The only hosts ever contacted (API, file CDN, the website's download redirects).
ALLOWED_HOSTS = frozenset({"api.thingiverse.com", "cdn.thingiverse.com", "www.thingiverse.com", "thingiverse.com"})
# Only the API host gets the bearer token; the CDN needs none and must not see it.
TOKEN_HOSTS = frozenset({"api.thingiverse.com"})
# The CDN answers 403 to a client that does not look like a browser on thingiverse.com.
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0 Safari/537.36")
REFERER = "https://www.thingiverse.com/"
MAX_DOWNLOAD = 200 * 1024 * 1024     # bytes; the same cap as a daemon upload (serve_http.MAX_UPLOAD)
MAX_API_BODY = 8 * 1024 * 1024        # a thing's JSON is a few KB; anything this big is not an API answer
MAX_REDIRECTS = 5
API_TIMEOUT_S = 20.0
DOWNLOAD_TIMEOUT_S = 60.0             # per socket operation (urllib's timeout), not the whole transfer
CHUNK = 256 * 1024
# What the print flow opens (site/src/lib/print/load.ts fileType). A zip is listed but not loadable.
PRINTABLE = (".stl", ".3mf", ".obj")
TOKEN_ENV = "BEAMBAM_THINGIVERSE_TOKEN"
TOKEN_HELP = (
    "Thingiverse needs an app token for beambam to read a thing's files. Make one (free) at "
    "https://www.thingiverse.com/apps/create: sign in, choose \"Desktop app\", give it a name, accept the terms, "
    "and copy its \"App Token\". Then start the daemon with --thingiverse-token <token>, or put "
    f"{TOKEN_ENV}=<token> in beambam's .env file (~/.x2d/.env) and restart it."
)

_THING_RE = re.compile(r"(?:^|[/:])thing:(\d{1,12})(?:$|[/?#])", re.I)


class ThingiverseError(Exception):
    """A failure in words for the user, with the HTTP status the daemon answers."""

    def __init__(self, message: str, status: int = 502, *, need_token: bool = False) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.need_token = need_token


class _Response(Protocol):
    """The part of an http.client.HTTPResponse this module reads (tests pass fakes)."""

    status: int
    headers: Message

    def read(self, amt: int = ...) -> bytes: ...

    def close(self) -> None: ...


# open(request, timeout) -> response. Redirects are NOT followed by it: `_open` follows them itself, so every
# hop's host is checked. Injectable so tests need no network.
Opener = Callable[[urllib.request.Request, float], _Response]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Hand 3xx answers back to the caller instead of following them."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001, D102 - urllib's signature
        return None


def _default_opener() -> Opener:
    opener = urllib.request.build_opener(_NoRedirect())

    def open_(req: urllib.request.Request, timeout: float) -> _Response:
        try:
            resp: _Response = opener.open(req, timeout=timeout)
            return resp
        except urllib.error.HTTPError as e:   # 3xx (not followed) and 4xx/5xx: still a response to read
            return _ErrorResponse(e)
    return open_


class _ErrorResponse:
    """An HTTPError as a `_Response` (its `fp` may be None, and then it has no `status` of its own)."""

    def __init__(self, e: urllib.error.HTTPError) -> None:
        self._e = e
        self.status = int(e.code)
        self.headers: Message = e.headers if e.headers is not None else Message()

    def read(self, amt: int = -1) -> bytes:
        try:
            return self._e.read(amt) if self._e.fp is not None else b""
        except OSError:
            return b""

    def close(self) -> None:
        try:
            self._e.close()
        except OSError:
            pass


def parse_thing_id(text: str) -> int:
    """The thing id in a pasted link: `https://www.thingiverse.com/thing:5421631`, `…/thing:5421631/files`,
    `thing:5421631`, or the bare number. Raises ThingiverseError (400) for anything else, including a link to
    another site."""
    t = (text or "").strip()
    if not t:
        raise ThingiverseError("paste a Thingiverse link, e.g. https://www.thingiverse.com/thing:5421631", 400)
    if t.isdigit() and len(t) <= 12:
        return int(t)
    if "://" in t or t.lower().startswith(("www.", "thingiverse.com")):
        u = urllib.parse.urlsplit(t if "://" in t else f"https://{t}")
        host = (u.hostname or "").lower()
        if u.scheme not in ("http", "https") or host not in ("www.thingiverse.com", "thingiverse.com"):
            raise ThingiverseError(f"not a Thingiverse link: {t[:200]}", 400)
        t = u.path
    m = _THING_RE.search(t)
    if not m or int(m.group(1)) <= 0:
        raise ThingiverseError(
            f"no thing number in {t[:200]!r}: paste a link like https://www.thingiverse.com/thing:5421631", 400)
    return int(m.group(1))


def resolve_token(explicit: str | None, environ: dict[str, str] | None = None) -> str | None:
    """The Thingiverse app token: the daemon flag, else $BEAMBAM_THINGIVERSE_TOKEN (also read from the config
    dir's .env at import). None when there is none."""
    import os
    env = os.environ if environ is None else environ
    for raw in (explicit, env.get(TOKEN_ENV)):
        if raw and raw.strip():
            return raw.strip()
    return None


def _check_url(url: str) -> str:
    """`url` if it is https on an allowed host, else ThingiverseError (502: Thingiverse sent it)."""
    try:
        u = urllib.parse.urlsplit(url)
        host = (u.hostname or "").lower()
        port = u.port
    except ValueError:
        raise ThingiverseError("Thingiverse sent an address beambam cannot read", 502) from None
    if u.scheme != "https" or host not in ALLOWED_HOSTS or port not in (None, 443) or u.username or u.password:
        raise ThingiverseError(
            f"Thingiverse pointed to {u.scheme}://{host or '?'}, which beambam does not fetch from "
            f"(only {', '.join(sorted(ALLOWED_HOSTS))} over https)", 502)
    return url


@dataclass
class Client:
    """Thingiverse's API with one token. `opener` is injectable (tests)."""

    token: str
    opener: Opener | None = None

    def _open(self, url: str, *, timeout: float) -> _Response:
        """GET `url`, following up to MAX_REDIRECTS redirects, each hop host-checked; the bearer token only on
        `TOKEN_HOSTS`. Returns the final non-redirect response (any status)."""
        open_ = self.opener or _default_opener()
        for _hop in range(MAX_REDIRECTS + 1):
            _check_url(url)
            headers = {"User-Agent": USER_AGENT, "Referer": REFERER, "Accept": "*/*"}
            if (urllib.parse.urlsplit(url).hostname or "").lower() in TOKEN_HOSTS:
                headers["Authorization"] = f"Bearer {self.token}"
            req = urllib.request.Request(url, headers=headers, method="GET")
            try:
                resp = open_(req, timeout)
            except (urllib.error.URLError, OSError) as e:
                reason = getattr(e, "reason", e)
                raise ThingiverseError(f"could not reach Thingiverse: {reason}", 504) from None
            if resp.status in (301, 302, 303, 307, 308):
                loc = resp.headers.get("Location") or ""
                resp.close()
                if not loc:
                    raise ThingiverseError("Thingiverse redirected without saying where", 502)
                url = urllib.parse.urljoin(url, loc)
                continue
            return resp
        raise ThingiverseError("Thingiverse redirected too many times", 502)

    def _api(self, path: str) -> Any:
        """GET an API path and parse its JSON; 401/403/404 and others as ThingiverseError."""
        resp = self._open(f"{API_BASE}{path}", timeout=API_TIMEOUT_S)
        try:
            status = resp.status
            raw = resp.read(MAX_API_BODY + 1)
        except (OSError, TimeoutError) as e:
            raise ThingiverseError(f"Thingiverse stopped answering: {e}", 504) from None
        finally:
            resp.close()
        if status in (401, 403):
            raise ThingiverseError(
                "Thingiverse refused beambam's app token (it may be mistyped or revoked). " + TOKEN_HELP,
                412, need_token=True)
        if status == 404:
            raise ThingiverseError("Thingiverse has no such thing (it may be private, removed or a typo)", 404)
        if status == 429:
            raise ThingiverseError("Thingiverse is limiting requests: try again in a minute", 503)
        if status != 200:
            raise ThingiverseError(f"Thingiverse answered HTTP {status}", 502)
        if len(raw) > MAX_API_BODY:
            raise ThingiverseError("Thingiverse's answer was far too large", 502)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ThingiverseError("Thingiverse's answer was not JSON", 502) from None

    def thing(self, thing_id: int) -> dict[str, Any]:
        """GET /things/{id}: the raw thing object."""
        got = self._api(f"/things/{int(thing_id)}")
        if not isinstance(got, dict):
            raise ThingiverseError("Thingiverse's thing answer had an unexpected shape", 502)
        return got

    def files(self, thing_id: int) -> list[dict[str, Any]]:
        """GET /things/{id}/files: the raw file objects."""
        got = self._api(f"/things/{int(thing_id)}/files")
        if not isinstance(got, list):
            raise ThingiverseError("Thingiverse's file list had an unexpected shape", 502)
        return [f for f in got if isinstance(f, dict)]

    def download(self, url: str, max_bytes: int = MAX_DOWNLOAD) -> bytes:
        """The bytes at `url` (host-checked, redirects followed and checked), at most `max_bytes`."""
        resp = self._open(url, timeout=DOWNLOAD_TIMEOUT_S)
        try:
            if resp.status in (401, 403):
                raise ThingiverseError(f"Thingiverse refused the download (HTTP {resp.status})", 502)
            if resp.status != 200:
                raise ThingiverseError(f"Thingiverse answered HTTP {resp.status} for the file", 502)
            declared = resp.headers.get("Content-Length")
            if declared and declared.isdigit() and int(declared) > max_bytes:
                raise ThingiverseError(
                    f"the file is {int(declared) / 2**20:.0f} MB; beambam takes files up to {max_bytes / 2**20:.0f} MB",
                    413)
            out = bytearray()
            while True:
                chunk = resp.read(CHUNK)
                if not chunk:
                    break
                out += chunk
                if len(out) > max_bytes:
                    raise ThingiverseError(
                        f"the file is over {max_bytes / 2**20:.0f} MB, the most beambam takes", 413)
            return bytes(out)
        except (OSError, TimeoutError) as e:
            raise ThingiverseError(f"the download from Thingiverse stopped: {e}", 504) from None
        finally:
            resp.close()


def _kind(name: str) -> str:
    """`printable` (the print flow opens it), `zip`, or `other`."""
    n = name.lower()
    if n.endswith(PRINTABLE):
        return "printable"
    if n.endswith(".zip"):
        return "zip"
    return "other"


def _safe_https(url: Any) -> str | None:
    """A thumbnail / page URL to pass to the page: https on a Thingiverse host, else None."""
    if not isinstance(url, str) or not url:
        return None
    try:
        _check_url(url)
    except ThingiverseError:
        return None
    return url


def _int(v: Any) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _text(v: Any, limit: int = 300) -> str:
    return v.strip()[:limit] if isinstance(v, str) else ""


def summarise_file(f: dict[str, Any]) -> dict[str, Any] | None:
    """A file object as the page sees it (no download URLs: the page asks by id); None without an id/name."""
    fid = _int(f.get("id"))
    name = _text(f.get("name"), 255)
    if fid is None or not name:
        return None
    thumb = _safe_https(f.get("thumbnail"))
    if thumb is None and isinstance(f.get("default_image"), dict):
        thumb = _safe_https(f["default_image"].get("url"))
    return {"id": fid, "name": name, "size": _int(f.get("size")), "kind": _kind(name), "thumbnail": thumb}


def summarise_thing(thing_id: int, thing: dict[str, Any], files: list[dict[str, Any]]) -> dict[str, Any]:
    """The reply of POST /import/thingiverse: the thing's name, creator, licence (CC licences need attribution;
    "Non-Commercial" ones forbid commercial use) and its files, printable ones first."""
    raw_creator = thing.get("creator")
    creator: dict[str, Any] = raw_creator if isinstance(raw_creator, dict) else {}
    listed = [s for s in (summarise_file(f) for f in files) if s is not None]
    order = {"printable": 0, "zip": 1, "other": 2}
    listed.sort(key=lambda s: (order[s["kind"]], s["name"].lower()))
    licence = _text(thing.get("license"), 200)
    return {
        "ok": True,
        "thing": {
            "id": thing_id,
            "name": _text(thing.get("name"), 300) or f"thing:{thing_id}",
            "url": _safe_https(thing.get("public_url")) or f"https://www.thingiverse.com/thing:{thing_id}",
            "creator": _text(creator.get("name"), 200),
            "creator_url": _safe_https(creator.get("public_url")),
            "license": licence,
            "non_commercial": "non-commercial" in licence.lower() or "noncommercial" in licence.lower(),
            "thumbnail": _safe_https(thing.get("thumbnail")),
        },
        "files": listed,
        "printable": sum(1 for s in listed if s["kind"] == "printable"),
    }


def list_thing(client: Client, link: str) -> dict[str, Any]:
    """Parse `link`, read the thing and its files: the POST /import/thingiverse reply."""
    thing_id = parse_thing_id(link)
    return summarise_thing(thing_id, client.thing(thing_id), client.files(thing_id))


def fetch_file(client: Client, thing_id: int, file_id: int, max_bytes: int = MAX_DOWNLOAD) -> tuple[str, bytes]:
    """(name, bytes) of file `file_id` of thing `thing_id`. The file must be in the thing's own list (its URLs come
    from there, never from the caller) and printable. Prefers `direct_url` (the CDN), else `download_url` (the
    API, which redirects to the CDN)."""
    if thing_id <= 0 or file_id <= 0:
        raise ThingiverseError("expected a thing number and a file id", 400)
    match = next((f for f in client.files(thing_id) if _int(f.get("id")) == file_id), None)
    if match is None:
        raise ThingiverseError(f"thing:{thing_id} has no file {file_id}", 404)
    name = _text(match.get("name"), 255) or f"thing{thing_id}_{file_id}.stl"
    if _kind(name) != "printable":
        raise ThingiverseError(f"{name}: beambam opens .stl, .3mf and .obj files only", 415)
    urls = [u for u in (match.get("direct_url"), match.get("download_url")) if isinstance(u, str) and u]
    if not urls:
        raise ThingiverseError(f"Thingiverse gives no download address for {name}", 502)
    data = b""
    for i, url in enumerate(urls):
        try:
            data = client.download(url, max_bytes)
            break
        except ThingiverseError as e:
            # The CDN address refused or pointed somewhere not allowed: the API's download address is the
            # other way to the same bytes. A size refusal (413) or the last address's failure stands.
            if e.status == 413 or i == len(urls) - 1:
                raise
    if name.lower().endswith(".3mf") and data[:2] != b"PK":
        raise ThingiverseError(f"{name} from Thingiverse is not a complete 3MF (zip)", 502)
    if not data:
        raise ThingiverseError(f"{name} from Thingiverse is empty", 502)
    return name, data
