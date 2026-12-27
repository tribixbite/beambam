"""beambam.cli.daemon — long-running background-service handlers.

Phase 5d scaffold (`docs/BRIDGE_SPLIT_PLAN.md`). Hosts the daemons
that run indefinitely until SIGINT/SIGTERM — each one stands up its
own server/socket/MQTT-loop and parks the main thread waiting for
the OS signal.

Currently:
  cmd_webrtc       — WebRTC video gateway (delegates to runtime.webrtc.server)
  cmd_ha_publish   — Home Assistant MQTT publisher (one HAPublisher
                     per [printer:NAME] credentials section)

The bigger daemons (cmd_camera, cmd_serve, cmd_daemon) still live in
x2d_bridge.py because they share infrastructure with classes
(ServeServer, the multi-printer connection pool, the chamber-camera
ffmpeg pump) that haven't been hoisted into their own modules yet.
A later batch will move those once the supporting class hierarchies
relocate too.

x2d_bridge.py re-exports each handler so external + test callers
keep working.
"""
from __future__ import annotations

import argparse
import copy
import json
import os
import sys
import time
from typing import Any, Protocol, TypedDict

from beambam.state_hub import merge_report

# The project's own hosted control UIs. The daemon binds loopback only and the
# DNS-rebinding Host allow-list is enforced separately, so letting these two
# first-party origins reach the local API by default is safe — and it is their
# entire purpose (they drive the user's own daemon). Users add more with
# --cors-origin / $BEAMBAM_CORS_ORIGINS; pass --no-default-cors to drop these.
DEFAULT_CORS_ORIGINS: tuple[str, ...] = (
    "https://beambam.boo",
    "https://pokefit.party",
)


def resolve_cors_origins(args: argparse.Namespace) -> list[str]:
    """Browser origins the HTTP API accepts: the project's own front-ends
    (`DEFAULT_CORS_ORIGINS`) unless ``--no-default-cors``, then every
    ``--cors-origin``, then ``$BEAMBAM_CORS_ORIGINS`` (comma-separated).

    Order is preserved and duplicates are dropped so the daemon's startup
    banner can list exactly what it allows."""
    origins = ([] if getattr(args, "no_default_cors", False)
               else list(DEFAULT_CORS_ORIGINS))
    origins += list(getattr(args, "cors_origin", None) or [])
    origins += [o.strip() for o in os.environ.get(
        "BEAMBAM_CORS_ORIGINS", "").split(",") if o.strip()]
    seen: set[str] = set()
    out: list[str] = []
    for o in origins:
        key = o.rstrip("/")
        if key and key not in seen:
            seen.add(key)
            out.append(o)
    return out


class _StateConsumer(Protocol):
    """Anything with the queue manager / timelapse recorder hook."""

    def on_state(self, printer: str, state: dict | None) -> None: ...


class _StatePublisher(Protocol):
    """The StateHub surface the fan-out uses."""

    def publish(self, state: Any) -> None: ...


class PrinterStateFanout:
    """Per-printer ``X2DClient.on_state`` callback for the daemon.

    The printer sends full reports, partial delta reports and command
    replies on one topic. This folds every message into one merged
    document (:func:`beambam.state_hub.merge_report`: a command reply is
    kept under ``last_command`` so it cannot overwrite live ``print``
    fields such as ``command``, ``result`` or ``sequence_id``) and hands
    each consumer an immutable snapshot of it, so HTTP /state, SSE, the queue and the
    timelapse recorder always see the whole state: a delta carrying only
    a temperature no longer reads as an idle printer (which made the
    queue dispatch its next job mid-print).

    Runs on paho's network thread, so everything here is quick; queue
    dispatch runs on the queue manager's own worker thread.
    """

    def __init__(self, name: str, *,
                 hub: _StatePublisher | None = None,
                 consumers: tuple[_StateConsumer | None, ...] = (),
                 echo: bool = False) -> None:
        self.name = name
        self._hub = hub
        self._consumers = [c for c in consumers if c is not None]
        self._echo = echo
        self._merged: dict[str, Any] = {}
        # Replaced (never mutated) on each message, so HTTP threads can
        # serialise it without racing the network thread.
        self.snapshot: dict[str, Any] | None = None

    def __call__(self, message: dict) -> None:
        self._merged = merge_report(self._merged, message)
        snap = copy.deepcopy(self._merged)
        self.snapshot = snap
        # Fan out to every subscriber of the per-printer hub. Slow
        # consumers drop oldest entries; the MQTT thread never blocks.
        if self._hub is not None:
            try:
                self._hub.publish(snap)
            except Exception as e:
                print(f"[x2d-bridge] hub.publish({self.name}) failed: {e}",
                      file=sys.stderr)
        for consumer in self._consumers:
            try:
                consumer.on_state(self.name, snap)
            except Exception as e:
                print(f"[x2d-bridge] {type(consumer).__name__}.on_state"
                      f"({self.name}) failed: {e}", file=sys.stderr)
        if self._echo:
            # stdout stays an event log of the raw messages.
            print(json.dumps({"ts": time.time(), "printer": self.name,
                              "state": message}), flush=True)


def cmd_daemon(args: argparse.Namespace) -> int:
    """Multi-printer daemon (item #36).

    Spawns one X2DClient per printer section in ~/.x2d/credentials. If
    --printer is passed, only that one is started. State,
    last_message_ts and pushall polling are tracked per printer. The
    HTTP server routes `?printer=NAME` to the matching client.
    Connection failures are isolated: a single unreachable printer
    doesn't take down the others.
    """
    import argparse as _argparse
    import json
    import os
    import signal as _signal
    import sys
    import time
    from pathlib import Path
    from threading import Event, Thread
    from beambam.cli._helpers import _next_seq
    from beambam.config import Creds
    from beambam.ftps import upload_file
    from beambam.mqtt import X2DClient
    from beambam.filament_mapping import plan_print, read_project
    from beambam.print_job import PrintRefusal, start_print
    from beambam.state_hub import StateHub
    # A bad --http address must stop the daemon before it connects: inside the
    # HTTP thread it raised ValueError/OverflowError, which ended only that thread.
    if args.http:
        _host, _, port_s = str(args.http).rpartition(":")
        if not port_s.isdigit() or not 0 < int(port_s) < 65536:
            print(f"[x2d-bridge] --http {args.http!r}: expected HOST:PORT with a port 1-65535",
                  file=sys.stderr)
            return 2
    if getattr(args, "camera", False) or getattr(args, "camera_url", None):
        from urllib.parse import urlsplit as _split
        cu = _split(str(getattr(args, "camera_url", "") or "http://127.0.0.1:8766"))
        try:
            ok = cu.scheme == "http" and bool(cu.hostname) and cu.port is not None
        except ValueError:                       # port out of range
            ok = False
        if not ok:
            print(f"[x2d-bridge] --camera-url {args.camera_url!r}: expected http://HOST:PORT", file=sys.stderr)
            return 2
    # Canonical homes for everything we need:
    #   * `_serve_http`     — beambam.serve_http
    #   * `_WEB_DIR_DEFAULT`— beambam package root (sibling of beambam/)
    #   * `LOG_QUEUE`       — local stdlib logger; nothing else owns it
    import logging
    from beambam.serve_http import _serve_http
    from beambam import _WEB_DIR_DEFAULT
    LOG_QUEUE = logging.getLogger("x2d.queue")

    # Determine the set of printers to drive.
    if args.printer:
        names_to_run: list[str] = [args.printer]
    else:
        names = Creds.list_names()
        names_to_run = names if names else [""]
    # Per-printer merged-state fan-out (PrinterStateFanout), filled in
    # once the queue / timelapse consumers exist.
    fanouts: dict[str, PrinterStateFanout] = {}
    # Per-printer pub/sub hub. Drop-oldest-on-full so a slow SSE/HA
    # consumer can't backpressure the MQTT thread. Wired into the SSE
    # handler so /state.events pushes are immediate (no 1 Hz polling)
    # and a fresh client replays last_state on connect.
    hubs: dict[str, StateHub] = {
        n: StateHub(maxqueue=8) for n in names_to_run}

    # Item #55: optional queue manager. Hooks into per-printer state
    # callbacks so it can dispatch the next pending job when a printer
    # goes idle.
    # Item #56: optional timelapse recorder. Hooks per-printer state;
    # captures /snapshot.jpg every --timelapse-interval seconds during
    # active prints; saves under ~/.x2d/timelapses/<printer>/<job>/.
    timelapse_rec = None
    if getattr(args, "timelapse", False):
        from runtime.timelapse.recorder import TimelapseRecorder
        # Build a self-referential URL so the recorder pulls from
        # OUR /snapshot.jpg (which itself proxies the camera daemon).
        host_part, _, port_part = (args.http
                                    or "127.0.0.1:8765").rpartition(":")
        snap_host = (host_part
                     if host_part not in ("", "0.0.0.0")
                     else "127.0.0.1")
        timelapse_rec = TimelapseRecorder(
            snapshot_url=f"http://{snap_host}:{port_part}/snapshot.jpg",
            interval_s=float(args.timelapse_interval),
            # Our own /snapshot.jpg is Bearer-gated when a token is set.
            auth_token=args.auth_token or None)
        print(f"[x2d-bridge] timelapse recorder enabled "
              f"(every {args.timelapse_interval}s during prints)",
              file=sys.stderr)

    queue_mgr = None
    if getattr(args, "queue", False):
        from runtime.queue.manager import QueueManager
        from threading import Lock as _DispatchLock
        _dispatch_lock = _DispatchLock()

        def _dispatch_job(job) -> bool:
            """Upload the job's .gcode.3mf to the printer + start_print.
            Runs on the queue manager's worker thread (background
            dispatch), never on paho's network thread: request_state()
            below waits for a report that only that thread can deliver."""
            cli = clients.get(job.printer)
            if cli is None:
                LOG_QUEUE.warning(
                    "queue dispatch: no client for printer %r",
                    job.printer)
                return False
            try:
                with _dispatch_lock:
                    creds = cli.creds
                    # cache/: start_print points the printer at
                    # ftp:///cache/<name>; a root upload fails the
                    # firmware's file verify (err 84033544).
                    upload_file(creds, Path(job.gcode),
                                remote_name=Path(job.gcode).name,
                                remote_dir="cache")
                    # Per code-review #2: queue dispatch must validate
                    # AMS state at dispatch time — a job enqueued an
                    # hour ago may target a slot whose spool was
                    # swapped out since. local_path also lets
                    # start_print() auto-derive bed_type/bed_temp so
                    # heat profile matches the slice.
                    queued_3mf = Path(job.gcode)
                    live = cli.request_state(timeout=15.0)
                    # Unattended: hard errors AND soft mismatches refuse
                    # (nobody is there to confirm a different colour/brand).
                    plan = plan_print(read_project(queued_3mf), live,
                                      slot=int(job.slot))
                    if plan.errors or plan.warnings:
                        raise PrintRefusal(
                            "filament mapping not clean: "
                            + "; ".join(plan.errors + plan.warnings))
                    start_print(cli, queued_3mf.name,
                                use_ams=plan.use_ams,
                                local_path=queued_3mf,
                                plan=plan)
                LOG_QUEUE.info(
                    "queue dispatched %s → %s slot %d",
                    job.label or job.gcode, job.printer, job.slot)
                return True
            except Exception as e:
                LOG_QUEUE.exception(
                    "queue dispatch failed for %s: %s",
                    job.label or job.gcode, e)
                return False

        queue_mgr = QueueManager(dispatch_cb=_dispatch_job,
                                 background_dispatch=True)
        print(f"[x2d-bridge] queue enabled; persisted at "
              f"{queue_mgr._path}", file=sys.stderr)

    for name in names_to_run:
        fanouts[name] = PrinterStateFanout(
            name, hub=hubs.get(name),
            consumers=(queue_mgr, timelapse_rec),
            echo=not args.quiet)

    clients: dict[str, X2DClient] = {}
    failed: list[tuple[str, str]] = []
    for name in names_to_run:
        try:
            ns = _argparse.Namespace(ip=None, code=None, serial=None,
                                      printer=(name or None))
            creds = Creds.resolve(ns)
            cli = X2DClient(creds, on_state=fanouts[name])
            cli.connect()
            clients[name] = cli
            print(f"[x2d-bridge] {name or '<default>'}: connected to "
                  f"{creds.ip}", file=sys.stderr)
        except SystemExit as e:
            # Creds.resolve() exits with the full setup instructions; keep
            # them whole (printed once below) rather than repr()-ing them.
            failed.append((name, str(e.code)))
        except Exception as e:
            failed.append((name, str(e)))
            print(f"[x2d-bridge] {name or '<default>'}: connect "
                  f"failed: {e} — other printers continue",
                  file=sys.stderr)
    if not clients:
        print("[x2d-bridge] no printers reachable:", file=sys.stderr)
        for fname, why in failed:
            print(f"  {fname or '<default>'}: {why}", file=sys.stderr)
        return 2

    def _safe_pushall(name: str, cli: X2DClient) -> None:
        try:
            cli.publish({"pushing": {"sequence_id": _next_seq(),
                                      "command": "pushall"}})
        except Exception as e:
            print(f"[x2d-bridge] {name or '<default>'}: pushall "
                  f"failed: {e}", file=sys.stderr)

    def _request_versions(name: str, cli: X2DClient) -> None:
        # Firmware versions (printer, each AMS, buffer, …) only arrive as the
        # reply to `info.get_version`; merged into the cached state as `info`.
        try:
            cli.publish({"info": {"sequence_id": _next_seq(),
                                  "command": "get_version"}})
        except Exception as e:
            print(f"[x2d-bridge] {name or '<default>'}: get_version "
                  f"failed: {e}", file=sys.stderr)

    for name, cli in clients.items():
        _safe_pushall(name, cli)
        _request_versions(name, cli)

    stop = Event()
    # Set when the HTTP API cannot start (port taken, bad address): the
    # daemon then exits non-zero instead of running on without its API,
    # which looked like a healthy daemon while requests went to whatever
    # held the port.
    http_failed: list[str] = []

    if args.http:
        def get_state(printer: str):
            fo = fanouts.get(printer)
            return fo.snapshot if fo is not None else None

        def get_last_ts(printer: str):
            cli = clients.get(printer)
            return cli.last_message_ts if cli else 0.0

        def get_hub(printer: str):
            return hubs.get(printer)

        def _run_http(**kw) -> None:
            try:
                _serve_http(**kw)
            except (OSError, ValueError, OverflowError) as e:
                http_failed.append(str(e))
                print(f"[x2d-bridge] HTTP API on {args.http} failed to start: {e}; "
                      "stopping the daemon", file=sys.stderr)
                stop.set()

        Thread(target=_run_http,
               kwargs={"bind": args.http, "get_state": get_state,
                       "get_last_ts": get_last_ts,
                       "max_staleness": float(args.max_staleness),
                       "auth_token": args.auth_token or None,
                       "printer_names": list(clients.keys()),
                       "clients": clients,
                       "web_dir": _WEB_DIR_DEFAULT,
                       "queue_mgr": queue_mgr,
                       "timelapse_rec": timelapse_rec,
                       "get_hub": get_hub,
                       "allowed_hosts": list(
                           getattr(args, "allow_host", None) or []),
                       "cors_origins": resolve_cors_origins(args),
                       "camera_url": getattr(args, "camera_url", None),
                       "thingiverse_token": getattr(args, "thingiverse_token", "") or None},
               daemon=True).start()
        if getattr(args, "camera", False):
            # Only once the API is up: a daemon that exits on a failed bind must not leave a proxy behind.
            stop.wait(1.0)
            if not http_failed:
                _start_camera_proxy(args)

    period = max(1, int(args.interval))
    print(f"[x2d-bridge] daemon up; {len(clients)} printer(s); "
          f"polling every {period}s. Ctrl-C / SIGTERM to quit.",
          file=sys.stderr)

    def _handle_sig(signum, frame):  # noqa: ARG001
        stop.set()

    _signal.signal(_signal.SIGINT, _handle_sig)
    _signal.signal(_signal.SIGTERM, _handle_sig)

    last_versions = time.time()
    while not stop.is_set():
        if stop.wait(period):
            break
        refresh_versions = time.time() - last_versions >= 3600
        for name, cli in clients.items():
            _safe_pushall(name, cli)
            if refresh_versions:
                _request_versions(name, cli)
        if refresh_versions:
            last_versions = time.time()
    for cli in clients.values():
        try:
            cli.disconnect()
        except Exception:
            pass
    return 1 if http_failed else 0


def _start_camera_proxy(args: argparse.Namespace) -> None:
    """`daemon --camera`: start the camera proxy (`beambam cam start`, detached, ~/.x2d/cam.pid) on the
    --camera-url address, unless something already answers there. Failures are reported, not fatal: the rest
    of the API works without a camera."""
    from urllib.parse import urlsplit
    from beambam.cam import _cmd_cam_start
    from beambam.serve_http import camera_base, camera_listening
    url = camera_base(getattr(args, "camera_url", None))
    if camera_listening(url):
        print(f"[x2d-bridge] camera proxy already answering at {url}", file=sys.stderr)
        return
    u = urlsplit(url)
    if u.hostname not in ("127.0.0.1", "localhost", "::1"):
        print(f"[x2d-bridge] --camera: {url} is not on this machine; start its proxy there", file=sys.stderr)
        return
    # The daemon's own printer (`daemon --printer lab`), so the relay shows that printer's camera.
    ns = argparse.Namespace(bind=f"127.0.0.1:{u.port or 8766}", port=322, proto="rtsp", idle_timeout=30.0,
                            skip_check=False, auth_token="", foreground=False,
                            printer=getattr(args, "printer", None))
    try:
        rc = _cmd_cam_start(ns)
    except OSError as e:
        rc = 1
        print(f"[x2d-bridge] --camera: could not start the camera proxy: {e}", file=sys.stderr)
    if rc:
        print("[x2d-bridge] --camera: the camera proxy did not start (see ~/.x2d/cam.log); "
              "the live view stays off", file=sys.stderr)


def cmd_serve(args: argparse.Namespace) -> int:
    """Run the UNIX-socket daemon that the libbambu_networking.so shim
    talks to. See runtime/network_shim/PROTOCOL.md for the wire format.

    The ServeServer class (~960 LoC including its supporting
    _PrinterSession / _ConnHandler / _OpError types + the 14 _op_*
    handlers) lives in `beambam/serve_socket.py` as of Phase 5e batch 2.
    `x2d_bridge` re-exports `ServeServer` for back-compat with anything
    inspecting the old surface."""
    from pathlib import Path
    from beambam.serve_socket import ServeServer
    sock_path = Path(args.sock).expanduser()
    server = ServeServer(sock_path)
    return server.serve_forever()


def cmd_camera(args: argparse.Namespace) -> int:
    """Chamber-camera proxy daemon. Pulls H.264 from the printer's
    RTSPS endpoint (or the LVL_Local fallback on `--proto local`) and
    re-exposes it as:

      GET /cam.mjpeg     multipart/x-mixed-replace — browser-renderable
      GET /cam.jpg       single latest JPEG snapshot
      GET /cam.m3u8      HLS playlist (~12s sliding window of mpegts)
      GET /cam<N>.ts     HLS segments

    On-demand: the ffmpeg / lvl_local pump only runs while at least
    one /cam.mjpeg client is connected OR a touch endpoint was hit in
    the last `--idle-timeout` seconds. Item #89 (battery drain triage)
    — the eagerly-spawned pump used to burn ~66% CPU 24/7.
    """
    import http.server
    import re as _re
    import shutil
    import signal as _signal
    import socketserver
    import subprocess as _sp
    import sys
    import tempfile as _tempfile
    from urllib.parse import urlsplit
    import time
    from pathlib import Path
    from threading import Event, Lock, Thread
    from beambam.config import Creds
    from beambam.mqtt import X2DClient
    # _check_bearer + _x2d_search_roots both live in beambam/* canonical
    # homes since the Phase 5e split. Import directly to avoid going
    # through x2d_bridge's re-export surface (which missed
    # `_x2d_search_roots` in the 1.4.0 shim collapse).
    from beambam.serve_http_helpers import _check_bearer
    from beambam.presets import _x2d_search_roots

    creds = Creds.resolve(args)
    # Never block on stderr (see NonBlockingLog): a parent holding our
    # stderr pipe without reading it used to hang every request.
    from beambam.pipe_reader import NonBlockingLog
    _log = NonBlockingLog(sys.stderr)

    # Pre-flight: poke the printer's state to confirm RTSP is enabled.
    if not args.skip_check:
        try:
            cli = X2DClient(creds)
            cli.connect(timeout=8.0)
            state = cli.request_state(timeout=8.0)
            cli.disconnect()
            ipcam = state.get("print", {}).get("ipcam", {})
            rtsp_url = ipcam.get("rtsp_url", "disable")
            if rtsp_url == "disable":
                _log(
                    "[camera] printer reports "
                    "ipcam.rtsp_url=\"disable\".\n"
                    "         Enable LAN-mode liveview on the "
                    "printer's\n"
                    "         touchscreen (Settings → Network → "
                    "Liveview)\n"
                    "         and re-run. Or pass --skip-check to try "
                    "anyway.",
                    file=sys.stderr,
                )
                return 2
            elif (rtsp_url and not rtsp_url.startswith(
                    ("rtsp://", "rtsps://"))):
                _log(f"[camera] unexpected ipcam.rtsp_url: "
                      f"{rtsp_url}", file=sys.stderr)
                return 2
            _log(f"[camera] printer rtsp_url=ok "
                  f"({rtsp_url[:40]}...)", file=sys.stderr)
        except Exception as e:
            _log(f"[camera] state-pre-flight failed: {e} — "
                  f"continuing anyway", file=sys.stderr)

    if shutil.which("ffmpeg") is None:
        _log("[camera] ffmpeg not installed. "
              "`pkg install ffmpeg` first.", file=sys.stderr)
        return 2

    rtsp_url_full = (
        f"rtsps://bblp:{creds.code}@{creds.ip}:{args.port}"
        f"/streaming/live/1"
    )

    # Single shared frame buffer + cv. ffmpeg writes JPEG frames here;
    # every HTTP client reads the latest. We never queue history — old
    # frames are dropped, viewers see live.
    state_lock = Lock()
    class _Frame(TypedDict):
        data: bytes
        ts: float
    latest_frame: _Frame = {"data": b"", "ts": 0.0}
    # Two events:
    #   global_stop  — SIGINT/SIGTERM only; tears down the whole daemon
    #   local_stop   — per-pump-instance; the supervisor sets this when
    #                  the idle reaper decides ffmpeg can rest. A fresh
    #                  Event is created for each new pump spawn.
    global_stop = Event()

    # HLS output dir (item #20). Each segment is ~2s of mpegts; we keep
    # a sliding window of 6 (12s of buffer) and let ffmpeg auto-delete
    # older ones via -hls_flags delete_segments. Cleaned up at exit.
    hls_dir = Path(_tempfile.gettempdir()) / f"beambam-hls-{args.bind.rpartition(':')[2]}"
    hls_dir.mkdir(parents=True, exist_ok=True)
    for stale in [*hls_dir.glob("cam*.ts"), *hls_dir.glob("cam.m3u8*")]:
        try:
            stale.unlink()
        except OSError:
            pass
    hls_playlist = hls_dir / "cam.m3u8"
    hls_segment_pattern = hls_dir / "cam%04d.ts"

    def ffmpeg_pump(local_stop: Event):
        backoff = 1.0
        while not local_stop.is_set() and not global_stop.is_set():
            cmd = [
                "ffmpeg",
                "-loglevel", "error",
                "-rtsp_transport", "tcp",
                # Socket I/O timeout (µs): without it a stalled RTSPS
                # stream never EOFs, so the pump never reconnects and
                # viewers freeze on the last frame.
                "-timeout", "10000000",
                "-i", rtsp_url_full,
                # Output 1: MJPEG-on-stdout, consumed by the JPEG
                # buffer below for /cam.mjpeg + /cam.jpg.
                "-map", "0:v",
                "-an",
                "-c:v", "mjpeg",
                "-q:v", "5",
                "-f", "image2pipe",
                "-update", "1",
                "pipe:1",
                # Output 2: HLS segments + playlist for /cam.m3u8.
                # -c:v copy when the input is already H.264 (the X2D's
                # RTSPS stream); ffmpeg falls back to re-encode if not.
                "-map", "0:v",
                "-an",
                "-c:v", "copy",
                "-f", "hls",
                "-hls_time", "2",
                "-hls_list_size", "6",
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename", str(hls_segment_pattern),
                str(hls_playlist),
            ]
            _log(f"[camera] spawning ffmpeg (port {args.port})",
                  file=sys.stderr)
            proc = _sp.Popen(cmd, stdout=_sp.PIPE, stderr=_sp.PIPE,
                             close_fds=True)
            # PIPE was requested above, so stdout/stderr are guaranteed
            # non-None — assert for the type-checker.
            assert proc.stdout is not None
            assert proc.stderr is not None
            try:
                jpeg_buf = b""
                # stdout is read in a thread (PipeReader) and polled with
                # a timeout, so the idle reaper can stop ffmpeg promptly
                # without waiting for the next chunk. Not select() on the
                # pipe: Windows' select takes sockets only (WinError
                # 10038). stderr is drained too, or a full pipe would
                # block ffmpeg.
                from beambam.pipe_reader import (
                    PipeReader, TailReader, split_jpeg_frames)
                out = PipeReader(proc.stdout, name="camera-ffmpeg-out")
                err = TailReader(proc.stderr, name="camera-ffmpeg-err")
                while (not local_stop.is_set()
                        and not global_stop.is_set()):
                    chunk = out.get(timeout=0.5)
                    if chunk is None:
                        continue
                    if not chunk:
                        _log(f"[camera] ffmpeg eof; stderr tail: "
                              f"{err.tail(400, wait=2.0)}",
                              file=sys.stderr)
                        break
                    # MJPEG single-image output writes back-to-back
                    # JPEGs: keep the most recent complete frame.
                    frame, jpeg_buf = split_jpeg_frames(jpeg_buf + chunk)
                    if frame is not None:
                        with state_lock:
                            latest_frame["data"] = frame
                            latest_frame["ts"]   = time.time()
            finally:
                # Reap the subprocess cleanly — terminate, wait,
                # escalate to kill if necessary, then wait again.
                # Without the final wait() after kill() the process
                # becomes a zombie (<defunct> in ps) until the daemon
                # itself exits.
                try:
                    proc.terminate()
                    proc.wait(timeout=2)
                except _sp.TimeoutExpired:
                    try:
                        proc.kill()
                        proc.wait(timeout=2)
                    except Exception:
                        pass
                except Exception:
                    pass
            if local_stop.is_set() or global_stop.is_set():
                break
            _log(f"[camera] reconnecting in {backoff:.1f}s",
                  file=sys.stderr)
            local_stop.wait(backoff)
            backoff = min(backoff * 2, 30.0)
        # On pump exit (idle reaper or shutdown), invalidate the
        # cached frame so the next supervisor spawn can't serve a
        # stale image.
        with state_lock:
            latest_frame["data"] = b""
            latest_frame["ts"] = 0.0

    def lvl_local_pump(local_stop: Event):
        # Push module path so a repo-checkout install also imports
        # it. Same dev-vs-dist multi-root lookup as
        # _x2d_search_roots().
        for root in _x2d_search_roots():
            cand = root / "runtime" / "network_shim"
            if (cand / "lvl_local.py").exists():
                sys.path.insert(0, str(cand))
                break
        try:
            import lvl_local
        except ImportError as e:
            _log(f"[camera] lvl_local module unavailable: {e}",
                  file=sys.stderr)
            return

        def _store(jpeg, ts):
            if local_stop.is_set() or global_stop.is_set():
                raise SystemExit
            with state_lock:
                latest_frame["data"] = jpeg
                latest_frame["ts"] = time.time()

        try:
            lvl_local.stream_frames(
                creds.ip, creds.code, on_frame=_store)
        except SystemExit:
            pass
        except lvl_local.LVLLocalError as e:
            # Fatal vs transient is hard to know — surface and let
            # the outer reconnect logic in stream_frames handle the
            # retry (which it does until it gets a non-LVLLocalError).
            _log(f"[camera] LVL_Local fatal: {e}",
                  file=sys.stderr)
        # On pump exit, invalidate the cached frame (see ffmpeg_pump
        # for rationale).
        with state_lock:
            latest_frame["data"] = b""
            latest_frame["ts"] = 0.0

    if args.proto == "local":
        _log("[camera] proto=local — using TLS:6000 LVL_Local stream",
              file=sys.stderr)
        pump_factory = lvl_local_pump
        pump_label = "lvl_local"
    else:
        pump_factory = ffmpeg_pump
        pump_label = "ffmpeg"

    # ---------------------------------------------------------------------
    # On-demand pump supervisor (item-89 — battery drain triage).
    # Previously the pump (ffmpeg or lvl_local) was eagerly started at
    # daemon launch and ran 24/7 at ~66% CPU even when nobody was viewing
    # the stream. The supervisor lazy-spawns the pump on first request,
    # tracks long-poll viewers (refcount) plus one-shot endpoint hits
    # (last-touch deadline), and the reaper thread terminates the pump
    # after IDLE_TIMEOUT seconds of zero activity. Touch endpoints
    # (/cam.jpg, /cam.m3u8, /cam*.ts) keep the pump alive between polls.
    # ---------------------------------------------------------------------
    class CameraStreamSupervisor:
        IDLE_TIMEOUT = float(getattr(args, "idle_timeout", 30.0))
        # max seconds to wait for ffmpeg's first JPEG
        FIRST_FRAME_TIMEOUT = 8.0

        def __init__(self):
            self._lock = Lock()
            self._refs = 0
            self._last_touch = 0.0
            self._local_stop: Event | None = None
            self._thread: Thread | None = None
            self._reaper = Thread(target=self._reap_loop,
                                   name="camera-reaper",
                                   daemon=True)
            self._reaper.start()

        def _ensure_running_locked(self) -> None:
            if (self._thread is not None
                    and self._thread.is_alive()):
                return
            self._local_stop = Event()
            local = self._local_stop
            self._thread = Thread(
                target=lambda: pump_factory(local),
                name=f"camera-pump-{pump_label}",
                daemon=True)
            _log(f"[camera] starting {pump_label} pump "
                  f"(refs={self._refs}, "
                  f"idle_timeout={self.IDLE_TIMEOUT}s)",
                  file=sys.stderr)
            self._thread.start()

        def acquire(self) -> None:
            with self._lock:
                self._refs += 1
                self._last_touch = time.time()
                self._ensure_running_locked()

        def release(self) -> None:
            with self._lock:
                if self._refs > 0:
                    self._refs -= 1

        def touch(self) -> None:
            with self._lock:
                self._last_touch = time.time()
                self._ensure_running_locked()

        def wait_for_frame(self, timeout: float) -> bool:
            """Block until latest_frame has data, or timeout expires.
            Used by /cam.jpg and /cam.m3u8 on the cold-start path so
            the first request after idle doesn't 503 immediately."""
            deadline = time.time() + timeout
            while time.time() < deadline:
                if global_stop.is_set():
                    return False
                with state_lock:
                    if latest_frame["data"]:
                        return True
                time.sleep(0.1)
            with state_lock:
                return bool(latest_frame["data"])

        def _reap_loop(self) -> None:
            while not global_stop.is_set():
                global_stop.wait(2.0)
                if global_stop.is_set():
                    break
                with self._lock:
                    if (self._thread is None
                            or not self._thread.is_alive()):
                        continue
                    if self._refs > 0:
                        continue
                    idle = time.time() - self._last_touch
                    if idle <= self.IDLE_TIMEOUT:
                        continue
                    _log(f"[camera] idle {idle:.0f}s ≥ "
                          f"{self.IDLE_TIMEOUT}s with no viewers; "
                          f"stopping {pump_label} pump",
                          file=sys.stderr)
                    if self._local_stop is not None:
                        self._local_stop.set()
                    # Don't join here — the pump thread cleans up its
                    # own subprocess in its finally block. is_alive()
                    # check on the next reap pass tells us when it's
                    # done.

        def shutdown(self) -> None:
            with self._lock:
                if self._local_stop is not None:
                    self._local_stop.set()

    supervisor = CameraStreamSupervisor()

    # Tiny HTTP server. Two endpoints:
    #   /cam.mjpeg  → multipart/x-mixed-replace (browser-renderable)
    #   /cam.jpg    → single latest JPEG
    # Same DNS-rebinding guard as the main daemon: without it a web page on
    # an attacker's domain that resolves to 127.0.0.1 could read the camera
    # feed (open when no --auth-token is set). IP-literal Hosts are always
    # accepted, so 127.0.0.1:8766 / a LAN IP keep working.
    # The allowed set is filled in once the bind host is parsed (below).
    from beambam.http_validate import allowed_host_names, request_guard_error
    cam_host_allow: set[str] = set()

    class CameraHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_): return
        def do_GET(self):  # noqa: N802
            err = request_guard_error("GET", urlsplit(self.path).path,
                                      self.headers, frozenset(cam_host_allow))
            if err is not None:
                self.send_error(err[0], err[1])
                return
            if not _check_bearer(self, args.auth_token or None, host):
                return
            # Route on the path alone: browsers add ?t=<ms> cache
            # busters to /cam.jpg, which used to 404.
            path = urlsplit(self.path).path
            try:
                self._route(path)
            except ConnectionError:
                # Viewer went away (BrokenPipe / ConnectionReset, and
                # ConnectionAborted on Windows): nothing to answer.
                return

        def _route(self, path: str) -> None:
            if path in ("/cam.mjpeg", "/"):
                # Long-poll viewer — refcount the supervisor so the
                # pump stays alive while this client is connected,
                # even if no touch endpoints are being hit.
                supervisor.acquire()
                try:
                    # Wait briefly for the pump's first frame so we
                    # don't send headers and then immediately stall.
                    supervisor.wait_for_frame(
                        supervisor.FIRST_FRAME_TIMEOUT)
                    self.send_response(200)
                    self.send_header(
                        "Content-Type",
                        "multipart/x-mixed-replace; "
                        "boundary=frame")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    last_ts = 0.0
                    try:
                        while not global_stop.is_set():
                            with state_lock:
                                frame = latest_frame["data"]
                                ts    = latest_frame["ts"]
                            if frame and ts > last_ts:
                                last_ts = ts
                                self.wfile.write(b"--frame\r\n")
                                self.wfile.write(
                                    b"Content-Type: image/jpeg\r\n")
                                self.wfile.write(
                                    f"Content-Length: {len(frame)}"
                                    f"\r\n\r\n".encode())
                                self.wfile.write(frame)
                                self.wfile.write(b"\r\n")
                                self.wfile.flush()
                            else:
                                time.sleep(0.05)
                    except ConnectionError:
                        return
                finally:
                    supervisor.release()
            elif path == "/cam.jpg":
                supervisor.touch()
                with state_lock:
                    frame = latest_frame["data"]
                if not frame:
                    # Cold-start path: pump might have just spawned
                    # and is waiting for its first JPEG. Block briefly
                    # so the caller gets a frame instead of 503.
                    supervisor.wait_for_frame(
                        supervisor.FIRST_FRAME_TIMEOUT)
                    with state_lock:
                        frame = latest_frame["data"]
                if not frame:
                    self.send_response(503)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(frame)))
                self.end_headers()
                self.wfile.write(frame)
            elif path == "/cam.m3u8":
                # HLS playlist (item #20). 503 until ffmpeg has
                # emitted at least one segment and the playlist file
                # exists.
                supervisor.touch()
                if not hls_playlist.exists():
                    # Cold-start path: wait briefly for ffmpeg to emit
                    # the first segment after a lazy spawn.
                    deadline = (time.time()
                                + supervisor.FIRST_FRAME_TIMEOUT)
                    while (time.time() < deadline
                            and not hls_playlist.exists()):
                        if global_stop.is_set():
                            break
                        time.sleep(0.2)
                if not hls_playlist.exists():
                    self.send_response(503)
                    self.end_headers()
                    return
                try:
                    body = hls_playlist.read_bytes()
                except OSError:
                    self.send_response(503)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header(
                    "Content-Type",
                    "application/vnd.apple.mpegurl")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif path.startswith("/cam") and path.endswith(".ts"):
                # HLS segment. Validate the filename to prevent path
                # traversal (only `cam<digits>.ts` shape allowed).
                supervisor.touch()
                seg_name = path[1:]  # strip leading slash
                if not _re.fullmatch(r"cam\d+\.ts", seg_name):
                    self.send_response(404)
                    self.end_headers()
                    return
                seg = hls_dir / seg_name
                if not seg.exists():
                    self.send_response(404)
                    self.end_headers()
                    return
                try:
                    body = seg.read_bytes()
                except OSError:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "video/mp2t")
                self.send_header("Cache-Control", "max-age=10")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

    class ThreadingServer(socketserver.ThreadingMixIn,
                          http.server.HTTPServer):
        daemon_threads = True
        # On Windows SO_REUSEADDR lets a second proxy bind a port that is
        # already in use, with no error; requests then reach either one (stale
        # camera proxies piled up on 8766 that way). Keep it for POSIX only,
        # where it just allows rebinding during TIME_WAIT.
        allow_reuse_address = sys.platform != "win32"

    host, _, port = args.bind.rpartition(":")
    host = host or "127.0.0.1"
    port = int(port)
    cam_host_allow.update(allowed_host_names(host, getattr(args, "allow_host", None) or []))
    server = ThreadingServer((host, port), CameraHandler)

    def _stop(signum, frame):  # noqa: ARG001
        global_stop.set()
        supervisor.shutdown()
        server.shutdown()
    _signal.signal(_signal.SIGINT,  _stop)
    _signal.signal(_signal.SIGTERM, _stop)

    _log(f"[camera] HTTP at http://{host}:{port}/cam.mjpeg "
          f"(JPEG snapshot /cam.jpg, HLS /cam.m3u8). On-demand pump "
          f"(idles after {CameraStreamSupervisor.IDLE_TIMEOUT}s of "
          f"no viewers).", file=sys.stderr)
    _log(f"[camera] HLS segments → {hls_dir}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        global_stop.set()
        supervisor.shutdown()
        server.server_close()
        # HLS cleanup — best-effort: only the files ffmpeg wrote; the
        # per-port directory is reused by the next run.
        for seg in [*hls_dir.glob("cam*.ts"), *hls_dir.glob("cam.m3u8*")]:
            try:
                seg.unlink()
            except OSError:
                pass
    return 0


def cmd_webrtc(args: argparse.Namespace) -> int:
    """Run the WebRTC video gateway (item #45). Pulls JPEG frames from
    a running camera daemon and re-publishes them as a live VP8/H.264
    track over WebRTC. Sub-second latency vs HLS's ~6-8 s.

    The signaling endpoint is POST /cam.webrtc/offer; the static viewer
    page is GET /cam.webrtc.html.
    """
    try:
        from runtime.webrtc.server import run as _run_webrtc
    except ImportError as e:
        print(f"[x2d-bridge] webrtc deps missing: {e}\n"
              f"  Install: python3.12 -m pip install --no-build-isolation "
              f"aiortc 'av==13.1.0' aiohttp\n"
              f"  See docs/MCP.md §2 for Termux-specific libsrtp "
              f"build steps.", file=sys.stderr)
        return 2
    host_part, _, port_part = args.bind.rpartition(":")
    host = host_part or "127.0.0.1"
    port = int(port_part)
    stun = ([s.strip() for s in args.stun.split(",") if s.strip()]
            if args.stun else None)
    return _run_webrtc(host=host, port=port,
                       camera_url=args.camera_url,
                       frame_hz=float(args.frame_hz),
                       stun_servers=stun,
                       auth_token=getattr(args, "auth_token", "") or None)


def cmd_ha_publish(args: argparse.Namespace) -> int:
    """Bridge a running x2d_bridge.py daemon's state to a Home Assistant
    MQTT broker via the HA discovery protocol (item #50). Without
    `--printer`, spawns one HAPublisher per `[printer:NAME]` section
    in ~/.x2d/credentials so HA gets a separate Device per printer
    (item #54). Connection failures are isolated — if one printer's
    publisher errors out, the others stay up."""
    import logging
    import os
    import re
    import signal as _signal
    from threading import Event
    from beambam.config import Creds

    try:
        from runtime.ha.publisher import HAPublisher, fetch_serial_from_daemon
    except ImportError as e:
        print(f"[x2d-bridge] HA publisher import failed: {e}\n"
              "  Required: paho-mqtt (already a bridge dep).",
              file=sys.stderr)
        return 2

    # The printer serial is the HA identity (unique_ids, topics, device
    # identifiers). Resolve it the same way however `ha` is started —
    # --device-serial, then the credentials file, then the daemon's own
    # state (print.upgrade_state.sn) — and never fall back to the printer
    # name, which used to give a second set of entities after a restart
    # with/without --printer.
    def _resolve_serial(name: str) -> str:
        try:
            serial = Creds.resolve(argparse.Namespace(
                ip=None, code=None, serial=None, printer=(name or None))).serial
        except SystemExit:
            serial = ""
        return serial or fetch_serial_from_daemon(
            args.daemon_url, name, args.daemon_token or None)

    names = [args.printer] if args.printer else (Creds.list_names() or [""])
    if args.device_serial and len(names) > 1:
        print("[x2d-ha] --device-serial needs --printer when several printers "
              "are configured", file=sys.stderr)
        return 2
    targets: list[tuple[str, str]] = []
    failed: list[tuple[str, str]] = []
    for name in names:
        serial = args.device_serial or _resolve_serial(name)
        if serial:
            targets.append((name, serial))
        else:
            failed.append((name, "serial unknown"))
            print(f"[x2d-ha] {name or '<default>'}: cannot resolve the printer "
                  "serial (credentials file and daemon /state both lack it); "
                  "pass --device-serial", file=sys.stderr)

    host_part, _, port_part = args.broker.rpartition(":")
    host = host_part or args.broker
    port = int(port_part) if port_part.isdigit() else 1883

    logging.basicConfig(
        level=os.environ.get("X2D_HA_LOG", "INFO"),
        format="[%(asctime)s] %(name)s %(levelname)s %(message)s")

    publishers: list = []
    for name, serial in targets:
        try:
            pub = HAPublisher(
                broker_host=host, broker_port=port,
                broker_username=args.broker_username or None,
                broker_password=args.broker_password or None,
                daemon_url=args.daemon_url,
                daemon_token=args.daemon_token or None,
                discovery_prefix=args.discovery_prefix,
                printer_name=name or "",
                device_serial=serial,
                device_model=args.device_model,
                birth_topic=args.ha_status_topic,
                configuration_url=args.configuration_url or None,
                # Device id that versions before 1.6 used when started
                # by name; its retained configs get cleared.
                legacy_device_ids=(
                    "x2d_" + re.sub(r"[^A-Za-z0-9_]", "_", name or "default"),))
            pub.start()
            publishers.append(pub)
            print(f"[x2d-ha] {name or '<default>'}: started "
                  f"device_id={pub.device_id} "
                  f"base_topic={pub.base_topic}",
                  file=sys.stderr, flush=True)
        except Exception as e:
            failed.append((name, str(e)))
            print(f"[x2d-ha] {name or '<default>'}: start failed: "
                  f"{e} — other printers continue", file=sys.stderr)

    if not publishers:
        print(f"[x2d-ha] no publishers started: {failed}",
              file=sys.stderr)
        return 2

    # Run until interrupted.
    stop = Event()
    def _handle(_n, _f): stop.set()
    _signal.signal(_signal.SIGINT, _handle)
    _signal.signal(_signal.SIGTERM, _handle)
    try:
        while not stop.is_set():
            stop.wait(1)
    finally:
        for p in publishers:
            try: p.stop()
            except Exception: pass
    return 0
