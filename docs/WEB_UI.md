# Thin web UI

(The beambam.boo print page — connect, file, preview, settings, slice, spools, print — is the SvelteKit app in
`site/src/routes/print/` and `site/src/lib/print/`; see "The beambam.boo print page" at the end. This document is
otherwise about the daemon's own static UI in `web/`.)

The bridge daemon serves a mobile-friendly remote-control surface at
`http://<host>:8765/`. No build step, no framework — three static
files in `web/` totalling ~22 KB.

## Layout

| Card             | What it shows / does |
|------------------|----------------------|
| Header           | printer name, connection pill, last-update timestamp, printer dropdown (multi-printer) |
| Temperatures     | nozzle, bed, chamber — live via SSE |
| Job              | filename, % progress bar, current/total layer, ETA |
| Camera           | three transport tabs: snapshot poll / native HLS / WebRTC |
| Controls         | pause / resume / stop, light on / off / flashing, heat presets (PLA / PETG / cool down) |
| AMS slots        | per-slot color swatches with material + matched filament profile name (#58) |
| Assistant        | chat panel powered by the local MCP toolset (#57) |
| Print queue      | drag-and-drop reorder, per-row cancel (#55) |
| Timelapses       | job picker, sampled thumbnails, "stitch MP4" + "play" (#56) |
| Bridge log       | last 60 actions performed via the UI |

## Start

```bash
beambam daemon \
    --http       0.0.0.0:8765 \
    --queue \
    --timelapse \
    --auth-token "$(openssl rand -hex 32)"
```

Then in any modern browser: `http://<host>:8765/`. On first visit,
the login page (`/login.html`) prompts for the token; it's persisted
to `localStorage` + a `x2d_token` cookie (the latter is what
EventSource uses since the JS API can't set headers on SSE).

For multi-printer setups, the header gains a printer dropdown that
re-targets every card.

## HTTP routes the UI uses

```
GET  /                      → /index.html
GET  /index.html /index.js /index.css
GET  /login.html /login.js
GET  /auth/info             → {auth_required, cookie_name}
GET  /auth/check            → 200 if bearer/cookie auth works
GET  /printers              → ["", "studio", "garage", ...]
GET  /state.events          → SSE: state JSON every 1s
GET  /state                 → snapshot of latest state
GET  /healthz               → uptime probe
GET  /metrics               → Prometheus exposition
POST /control/{pause,resume,stop,light,temp,ams_load,gcode}
GET  /cam.jpg /cam.mjpeg /cam.m3u8 /cam.webrtc.html
GET  /snapshot.jpg          → proxy of /cam.jpg for HA's image card
GET  /queue                 → list of pending+running jobs
POST /queue/{add,cancel,remove,move}
GET  /timelapses
GET  /timelapses/<p>/<j>    → frame list
GET  /timelapses/<p>/<j>/<NNNN>.jpg
POST /timelapses/<p>/<j>/stitch
GET  /timelapses/<p>/<j>/timelapse.mp4
GET  /colorsync/match?color=…&material=…
GET  /colorsync/state
POST /assistant/chat
```

## Auth

Loopback binds (127.0.0.1) stay open without `--auth-token` (the
single-user local case). Any non-loopback bind requires
`--auth-token` set; clients present it as either
`Authorization: Bearer <token>` (for fetch/curl) or `Cookie:
x2d_token=<token>` (for EventSource). See [`AUTH` section in this
doc's source](../runtime/webui/test_auth.py) for the full check
matrix — 28/28 PASS in CI.

### Cross-site requests and DNS rebinding

An open loopback daemon must not be drivable by whatever web page the
browser has open, so every request passes a guard
(`beambam/http_validate.py`) before auth:

* **Host** must be an IP literal, `localhost`, this machine's host
  name (and `<name>.local`), the bind host, or a name added with
  `--allow-host NAME` (repeatable) / `$X2D_ALLOWED_HOSTS=a,b` — a fully
  qualified name such as `pi.example.lan` goes there too. Anything else
  answers `421` — a DNS-rebinding page arrives with its own domain in
  `Host`.
* **POST** must not carry a cross-origin `Origin` (or
  `Sec-Fetch-Site: cross-site`) → `403`, unless the origin was given
  with `--cors-origin` (see `HTTP_API.md`), and must use
  `Content-Type: application/json` (raw-body routes `/analyze`,
  `/slice-print`, `/print/upload` and `/slice`:
  `application/octet-stream`) → otherwise `415`. Those are types a page
  cannot send cross-origin without a CORS preflight, which the daemon
  grants only to `--cors-origin` origins.

Scripts send the header: `curl -X POST -H 'Content-Type: application/json'
-d '{}' http://127.0.0.1:8765/control/pause`. Malformed bodies or fields
(non-numeric `Content-Length`, a JSON array, `"slot": "x"`) answer `400`
with `{"error": …}`.

### Control results

`POST /control/*` sends exactly like the CLI (`beambam.commands.send_command`:
`print.*` signed with the recovered key that X2D/H2D firmware requires) and
waits up to 4 s for the printer's answer:

| status | meaning |
|---|---|
| `200` | printer acknowledged (`verified: true`, `reply.err_code`) |
| `409` | printer refused: `err_code`, `reason`, readable `error` (incl. signing cause) |
| `504` | pause / resume / stop / ams_load sent but the printer never answered |
| `202` | light / temp / gcode / sound / ams_set sent, no answer (may be normal) |
| `502` | the MQTT publish itself failed |
| `503` | no live client for that printer |

## Mobile

The CSS uses a single-column layout below 720 CSS px (S25 Ultra
portrait at DPR 2.625 = 412 px wide → single-column kicks in).
Touch targets are ≥44 px per Apple HIG / Google MD3. Headless-
chromium screenshots at the S25 Ultra viewport committed at
`docs/webui-{portrait,landscape}-s25.png`.

## Test harnesses

```bash
PYTHONPATH=. python3.12 runtime/webui/test_webui.py     # 33/33 PASS
PYTHONPATH=. python3.12 runtime/webui/test_auth.py      # 28/28 PASS
PYTHONPATH=. python3.12 runtime/webui/test_mobile.py    # 14/14 PASS
```

## The beambam.boo print page: importing from Thingiverse

Step 02 ("Your file") has the drop zone and, under it, **Or import from Thingiverse**
(`site/src/lib/print/ThingiversePanel.svelte`, helpers in `thingiverse.ts`, client calls `Daemon.thingiverse` /
`thingiverseFile` in `daemon.ts`):

- The user pastes a link (`…/thing:N`, `…/thing:N/files`, `thing:N`); the page checks it (`parseThingRef`) and asks
  the daemon (`POST /import/thingiverse`, see [HTTP_API.md](HTTP_API.md)). The panel is shown only when `/healthz`
  lists `thingiverse-import`; when `/healthz` says `thingiverse_token: false`, or a request answers 412
  `need_token`, it shows the steps to make a Thingiverse app token and the start command with
  `--thingiverse-token`.
- The listing shows the thing (name linked to Thingiverse, creator, licence; "non-commercial" highlighted) and its
  files as touch-sized rows (checkbox, thumbnail with `referrerpolicy="no-referrer"`, name, size). Zips and other
  files are listed but disabled. One printable file is pre-selected.
- **Open this file**: the daemon downloads it (`POST /import/thingiverse/file`) and the page hands it to the same
  `takeFile` a dropped file goes through. **Open N files as one plate** (several `.stl` / `.obj`): each is
  downloaded, then `combineMeshes` writes one 3MF (`writeEdited3mf`, as mesh edit mode does) with one object per
  file, packed side by side clear of the X2D's right-nozzle exclusion (x < 20.5 mm), all on filament 1 (written as
  PLA; "slice with the spools' filaments" takes the spool's material). A `.3mf` opens alone. Parts that do not fit
  one plate are refused with a message to open them one at a time.
