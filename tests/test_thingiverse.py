"""tests/test_thingiverse.py — "Import from Thingiverse" (beambam.thingiverse + the daemon's /import/thingiverse).

No network: Thingiverse's API and CDN are a fake opener keyed by URL. Covers the link parser, the token lookup,
host validation on every redirect hop (no SSRF), the token going only to api.thingiverse.com, the download size
cap, and the HTTP routes (missing token, bad link, happy path with the file's bytes).
"""
from __future__ import annotations

import io
import json
import socket
import threading
import time
import urllib.error
import urllib.request
from email.message import Message
from typing import Any

import pytest

from beambam import thingiverse as tv

THING = 5421631
STL = b"\0" * 80 + (1).to_bytes(4, "little") + b"\0" * 50          # a 1-triangle binary STL
API_THING = {
    "id": THING, "name": "CrunchLabs Disc Launcher", "public_url": f"https://www.thingiverse.com/thing:{THING}",
    "thumbnail": "https://cdn.thingiverse.com/renders/aa/bb/disc_thumb_medium.jpg",
    "creator": {"name": "maker", "public_url": "https://www.thingiverse.com/maker"},
    "license": "Creative Commons - Attribution - Non-Commercial",
}
API_FILES = [
    {"id": 11, "name": "Knob.stl", "size": 1234, "thumbnail": "https://cdn.thingiverse.com/k_thumb.jpg",
     "direct_url": "https://cdn.thingiverse.com/assets/knob.stl",
     "download_url": "https://api.thingiverse.com/files/11/download"},
    {"id": 10, "name": "Disc.stl", "size": len(STL), "thumbnail": "http://evil.example/x.jpg",
     "direct_url": "https://cdn.thingiverse.com/assets/disc.stl",
     "download_url": "https://api.thingiverse.com/files/10/download"},
    {"id": 12, "name": "all_files.zip", "size": 9999, "download_url": "https://api.thingiverse.com/files/12/download"},
    {"id": 13, "name": "readme.pdf", "size": 10},
    {"name": "no id.stl"},
]


class FakeResp:
    """An http response with a status, headers and a body read in chunks."""

    def __init__(self, status: int, body: bytes = b"", headers: dict[str, str] | None = None) -> None:
        self.status = status
        self.headers = Message()
        for k, v in (headers or {}).items():
            self.headers[k] = v
        self._body = io.BytesIO(body)
        self.closed = False

    def read(self, amt: int = -1) -> bytes:
        return self._body.read(amt)

    def close(self) -> None:
        self.closed = True


class FakeNet:
    """Routes URL -> callable returning a FakeResp; records (url, headers) of every request."""

    def __init__(self, routes: dict[str, Any]) -> None:
        self.routes = routes
        self.calls: list[tuple[str, dict[str, str]]] = []

    def __call__(self, req: urllib.request.Request, timeout: float) -> FakeResp:
        url = req.full_url
        self.calls.append((url, {k.lower(): v for k, v in req.header_items()}))
        route = self.routes.get(url)
        if route is None:
            return FakeResp(404, b'{"error":"not found"}')
        return route() if callable(route) else route


def json_resp(obj: Any, status: int = 200) -> Any:
    return lambda: FakeResp(status, json.dumps(obj).encode(), {"Content-Type": "application/json"})


def api_routes(**extra: Any) -> dict[str, Any]:
    routes: dict[str, Any] = {
        f"https://api.thingiverse.com/things/{THING}": json_resp(API_THING),
        f"https://api.thingiverse.com/things/{THING}/files": json_resp(API_FILES),
        "https://cdn.thingiverse.com/assets/disc.stl": lambda: FakeResp(200, STL, {"Content-Length": str(len(STL))}),
    }
    routes.update(extra)
    return routes


# ----------------------------------------------------------------------------- link parsing + token

@pytest.mark.parametrize("text", [
    f"https://www.thingiverse.com/thing:{THING}",
    f"https://www.thingiverse.com/thing:{THING}/files",
    f"https://thingiverse.com/thing:{THING}?foo=1",
    f"http://www.thingiverse.com/thing:{THING}#comments",
    f"www.thingiverse.com/thing:{THING}",
    f"thing:{THING}",
    f"  {THING} ",
])
def test_parse_thing_id_accepts_links(text: str) -> None:
    assert tv.parse_thing_id(text) == THING


@pytest.mark.parametrize("text", [
    "", "   ", "https://www.printables.com/model/thing:123", "https://evil.example/thing:5",
    "https://www.thingiverse.com/maker", "thing:abc", "thing:0", "ftp://www.thingiverse.com/thing:5",
    "https://www.thingiverse.com.evil.example/thing:5",
])
def test_parse_thing_id_refuses_others(text: str) -> None:
    with pytest.raises(tv.ThingiverseError) as e:
        tv.parse_thing_id(text)
    assert e.value.status == 400


def test_resolve_token_order() -> None:
    assert tv.resolve_token("flag", {tv.TOKEN_ENV: "env"}) == "flag"
    assert tv.resolve_token("", {tv.TOKEN_ENV: " env "}) == "env"
    assert tv.resolve_token(None, {}) is None
    assert tv.resolve_token("  ", {tv.TOKEN_ENV: ""}) is None


# ----------------------------------------------------------------------------- listing

def test_list_thing_summary_and_token_only_to_the_api() -> None:
    net = FakeNet(api_routes())
    got = tv.list_thing(tv.Client("sekrit", net), f"https://www.thingiverse.com/thing:{THING}/files")
    t = got["thing"]
    assert t["name"] == "CrunchLabs Disc Launcher" and t["creator"] == "maker"
    assert t["license"].endswith("Non-Commercial") and t["non_commercial"] is True
    assert t["thumbnail"].startswith("https://cdn.thingiverse.com/")
    names = [f["name"] for f in got["files"]]
    assert names == ["Disc.stl", "Knob.stl", "all_files.zip", "readme.pdf"]      # printable first, no id dropped
    assert [f["kind"] for f in got["files"]] == ["printable", "printable", "zip", "other"]
    assert got["printable"] == 2
    disc = got["files"][0]
    assert disc["id"] == 10 and disc["size"] == len(STL)
    assert disc["thumbnail"] is None                                  # an http / foreign thumbnail is dropped
    assert all("url" not in k for f in got["files"] for k in f if k != "thumbnail")   # no download URLs
    for url, headers in net.calls:
        assert url.startswith("https://api.thingiverse.com/")
        assert headers["authorization"] == "Bearer sekrit"
        assert headers["referer"] == tv.REFERER and "Mozilla" in headers["user-agent"]


@pytest.mark.parametrize("status,code", [(401, 412), (403, 412), (404, 404), (429, 503), (500, 502)])
def test_api_errors_in_words(status: int, code: int) -> None:
    net = FakeNet({f"https://api.thingiverse.com/things/{THING}": json_resp({"error": "x"}, status)})
    with pytest.raises(tv.ThingiverseError) as e:
        tv.list_thing(tv.Client("t", net), f"thing:{THING}")
    assert e.value.status == code
    assert e.value.need_token is (code == 412)


def test_api_not_json() -> None:
    net = FakeNet({f"https://api.thingiverse.com/things/{THING}": lambda: FakeResp(200, b"<html>")})
    with pytest.raises(tv.ThingiverseError, match="not JSON"):
        tv.Client("t", net).thing(THING)


# ----------------------------------------------------------------------------- downloads

def test_fetch_file_prefers_the_cdn_and_sends_no_token_there() -> None:
    net = FakeNet(api_routes())
    name, data = tv.fetch_file(tv.Client("sekrit", net), THING, 10)
    assert name == "Disc.stl" and data == STL
    cdn = [h for u, h in net.calls if u.startswith("https://cdn.thingiverse.com/")]
    assert len(cdn) == 1 and "authorization" not in cdn[0] and cdn[0]["referer"] == tv.REFERER


def test_fetch_file_follows_an_api_redirect_to_the_cdn() -> None:
    files = [{"id": 10, "name": "Disc.stl", "download_url": "https://api.thingiverse.com/files/10/download"}]
    net = FakeNet(api_routes(**{
        f"https://api.thingiverse.com/things/{THING}/files": json_resp(files),
        "https://api.thingiverse.com/files/10/download":
            lambda: FakeResp(302, headers={"Location": "https://cdn.thingiverse.com/assets/disc.stl"}),
    }))
    assert tv.fetch_file(tv.Client("t", net), THING, 10) == ("Disc.stl", STL)
    assert [u for u, _ in net.calls][-2:] == ["https://api.thingiverse.com/files/10/download",
                                              "https://cdn.thingiverse.com/assets/disc.stl"]


@pytest.mark.parametrize("location", [
    "http://169.254.169.254/latest/meta-data/",          # cloud metadata
    "https://127.0.0.1:8765/control/stop",                 # the daemon itself
    "https://cdn.thingiverse.com.evil.example/x.stl",
    "http://cdn.thingiverse.com/assets/disc.stl",          # https only
    "https://cdn.thingiverse.com:8443/assets/disc.stl",    # default port only
    "https://user:pw@cdn.thingiverse.com/assets/disc.stl",
])
def test_a_redirect_off_thingiverse_is_refused(location: str) -> None:
    files = [{"id": 10, "name": "Disc.stl", "download_url": "https://api.thingiverse.com/files/10/download"}]
    net = FakeNet(api_routes(**{
        f"https://api.thingiverse.com/things/{THING}/files": json_resp(files),
        "https://api.thingiverse.com/files/10/download": lambda: FakeResp(302, headers={"Location": location}),
    }))
    with pytest.raises(tv.ThingiverseError, match="does not fetch from") as e:
        tv.fetch_file(tv.Client("t", net), THING, 10)
    assert e.value.status == 502
    assert all(u.startswith("https://api.thingiverse.com/") for u, _ in net.calls)   # never opened


def test_a_foreign_direct_url_falls_back_to_the_api_download() -> None:
    files = [{"id": 10, "name": "Disc.stl", "direct_url": "https://evil.example/disc.stl",
              "download_url": "https://api.thingiverse.com/files/10/download"}]
    net = FakeNet(api_routes(**{
        f"https://api.thingiverse.com/things/{THING}/files": json_resp(files),
        "https://api.thingiverse.com/files/10/download":
            lambda: FakeResp(302, headers={"Location": "/assets-redirect"}),
        "https://api.thingiverse.com/assets-redirect": lambda: FakeResp(200, STL),
    }))
    assert tv.fetch_file(tv.Client("t", net), THING, 10) == ("Disc.stl", STL)
    assert not any("evil" in u for u, _ in net.calls)


def test_redirect_loop_stops() -> None:
    loop = "https://api.thingiverse.com/files/10/download"
    net = FakeNet({loop: lambda: FakeResp(302, headers={"Location": loop})})
    with pytest.raises(tv.ThingiverseError, match="too many"):
        tv.Client("t", net).download(loop)
    assert len(net.calls) == tv.MAX_REDIRECTS + 1


def test_size_cap_by_header_and_by_stream() -> None:
    url = "https://cdn.thingiverse.com/assets/big.stl"
    declared = FakeNet({url: lambda: FakeResp(200, b"x" * 10, {"Content-Length": str(10**9)})})
    with pytest.raises(tv.ThingiverseError) as e:
        tv.Client("t", declared).download(url, max_bytes=1000)
    assert e.value.status == 413
    streamed = FakeNet({url: lambda: FakeResp(200, b"x" * 5000)})       # no Content-Length, too long
    with pytest.raises(tv.ThingiverseError) as e:
        tv.Client("t", streamed).download(url, max_bytes=1000)
    assert e.value.status == 413
    ok = FakeNet({url: lambda: FakeResp(200, b"x" * 1000)})
    assert len(tv.Client("t", ok).download(url, max_bytes=1000)) == 1000


def test_fetch_file_refusals() -> None:
    net = FakeNet(api_routes())
    c = tv.Client("t", net)
    with pytest.raises(tv.ThingiverseError) as e:
        tv.fetch_file(c, THING, 999)
    assert e.value.status == 404
    with pytest.raises(tv.ThingiverseError) as e:
        tv.fetch_file(c, THING, 12)                    # the zip
    assert e.value.status == 415
    bad3mf = [{"id": 20, "name": "x.3mf", "direct_url": "https://cdn.thingiverse.com/assets/x.3mf"}]
    net3 = FakeNet(api_routes(**{
        f"https://api.thingiverse.com/things/{THING}/files": json_resp(bad3mf),
        "https://cdn.thingiverse.com/assets/x.3mf": lambda: FakeResp(200, b"<html>not a zip</html>"),
    }))
    with pytest.raises(tv.ThingiverseError, match="not a complete 3MF"):
        tv.fetch_file(tv.Client("t", net3), THING, 20)


def test_network_failure_is_504() -> None:
    def down(req: urllib.request.Request, timeout: float) -> FakeResp:
        raise urllib.error.URLError("no route")
    with pytest.raises(tv.ThingiverseError) as e:
        tv.Client("t", down).thing(THING)
    assert e.value.status == 504


# ----------------------------------------------------------------------------- the daemon's routes

def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start(token: str | None) -> int:
    from beambam.serve_http import _serve_http
    import beambam.filament_mapping  # noqa: F401  (warm the lazy imports before the bind, as test_http_print)
    import beambam.print_service  # noqa: F401
    import beambam.slice_service  # noqa: F401
    port = _free_port()
    threading.Thread(target=_serve_http, daemon=True, kwargs=dict(
        bind=f"127.0.0.1:{port}", get_state=lambda _p: {}, get_last_ts=lambda _p: time.time(),
        printer_names=[""], cors_origins=["https://beambam.boo"], thingiverse_token=token)).start()
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
            break
        except OSError:
            time.sleep(0.05)
    return port


def _post(port: int, path: str, body: Any, headers: dict[str, str] | None = None) -> tuple[int, bytes, Message]:
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(), method="POST",
                               headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers


def test_routes_without_a_token_say_how_to_get_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(tv.TOKEN_ENV, raising=False)
    port = _start(None)
    code, raw, _ = _post(port, "/import/thingiverse", {"url": f"thing:{THING}"})
    body = json.loads(raw)
    assert code == 412 and body["need_token"] is True
    assert "thingiverse.com/apps/create" in body["token_help"]
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=10) as resp:
        health = json.loads(resp.read())
    assert "thingiverse-import" in health["capabilities"] and health["thingiverse_token"] is False


def test_routes_list_and_fetch(monkeypatch: pytest.MonkeyPatch) -> None:
    net = FakeNet(api_routes())
    monkeypatch.setattr(tv, "_default_opener", lambda: net)
    port = _start("sekrit")
    origin = {"Origin": "https://beambam.boo"}
    code, raw, headers = _post(port, "/import/thingiverse", {"url": f"https://www.thingiverse.com/thing:{THING}"},
                               origin)
    body = json.loads(raw)
    assert code == 200 and body["thing"]["license"].endswith("Non-Commercial")
    assert headers["Access-Control-Allow-Origin"] == "https://beambam.boo"
    assert b"sekrit" not in raw                                          # the token never reaches the page
    code, raw, headers = _post(port, "/import/thingiverse/file", {"thing": THING, "file": 10}, origin)
    assert code == 200 and raw == STL
    assert 'filename="Disc.stl"' in headers["Content-Disposition"]
    assert "Content-Disposition" in headers["Access-Control-Expose-Headers"]
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=10) as resp:
        assert json.loads(resp.read())["thingiverse_token"] is True


def test_routes_refuse_bad_requests(monkeypatch: pytest.MonkeyPatch) -> None:
    net = FakeNet(api_routes())
    monkeypatch.setattr(tv, "_default_opener", lambda: net)
    port = _start("sekrit")
    code, raw, _ = _post(port, "/import/thingiverse", {"url": "https://evil.example/thing:1"})
    assert code == 400 and "not a Thingiverse link" in json.loads(raw)["error"]
    code, raw, _ = _post(port, "/import/thingiverse", {})
    assert code == 400
    code, raw, _ = _post(port, "/import/thingiverse/file", {"thing": THING, "file": "10"})
    assert code == 400
    code, raw, _ = _post(port, "/import/thingiverse/file", {"thing": THING, "file": 12})
    assert code == 415
    code, _, _ = _post(port, "/import/thingiverse", {"url": f"thing:{THING}"}, {"Origin": "https://evil.example"})
    assert code == 403                                                   # other web pages are refused
    assert not net.calls or all(u.startswith("https://") for u, _ in net.calls)
