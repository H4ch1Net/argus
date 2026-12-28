# CLAUDE.md

Operational guide for working in this repository with Claude Code. Read this before writing code. The full rationale for every rule here lives in `gods-eye-view-master-plan.md`; this file is the short, binding version.

---

## What this project is

A live 3D globe (CesiumJS) that visualizes public data feeds: aircraft, ships, satellites, earthquakes, weather, surveillance infrastructure, and internet-infrastructure telemetry. It is a cybersecurity research project for personal use. It runs as one web app on three targets, in priority order: Samsung S25 Ultra (mobile-first), Linux (Kali), Windows; plus a terminal version (`argus tui`) for Linux terminals and SSH that shares the same data engine.

Based on `bilawalsidhu/gods-eye-view` (MIT, code only; data feeds keep their own terms).

---

## GUARDRAILS (non-negotiable, read first)

This project visualizes data that is already public. It never generates new surveillance of people and never acts against a target. Apply this test to any feature or code change:

> Does this query something already public, or does it act on / identify a specific person or target?

Reading already-public data is in scope. Creating new tracking of individuals, or acting against a host, is out.

**Never implement, even if asked mid-build:**

- **ALPR / plate reading.** No computer vision on camera feeds to extract or track license plates or vehicles. Mapping where cameras/readers are located is fine; reading what they see is not.
- **People-targeting OSINT.** No people-search, breach-data lookups on individuals, face/username-to-identity resolution, or social-media scraping to locate someone. Inputs are assets (IP, domain, cert, ASN, network), never people (name, username, face, phone).
- **Active / offensive tooling.** The in-app terminal and OSINT console run passive public-index lookups only. No port scanning, nmap/masscan, exploit frameworks, packet crafting, or anything that sends traffic at a third-party host. It reads indexes (Shodan already scanned it, CT already logged it, RIPE already published it); it does not touch targets.
- **Voice control, except spoken places handed over by the phone's assistant.** The owner allowed one form (round 11): Gemini or Google Assistant turns "navigate to ...", "find ... nearby" and navigation actions ("exit navigation", "what's my ETA") into Google's navigation app intents (geo: and geo.action: text), which Argus receives in Android Auto and on the phone (`core/nav/geoIntent.js`). The assistant does the listening. Argus itself never opens the microphone, runs speech recognition, listens in the background, or adds a voice stack like the reference's.

If a task drifts toward any of these, stop and flag it rather than implementing.

---

## Stack and conventions

- **CesiumJS + Vite + vanilla JS.** No framework (no React/Vue).
- **Input: Pointer Events only.** Never bind mouse, touch, or pen separately. Branch on `pointerType` only where genuinely required (pen pressure for the CCTV gizmo, hover for desktop tooltips).
- **No secrets in client code, ever.** Every API key, token, and secret lives behind the proxy (see below). If you find yourself putting a key in browser-reachable code, that is a bug.
- **No em dashes** in generated docs, comments, or committed prose. Use colons, commas, or parentheses.
- **Prefer editing existing files** over adding new ones. Keep the core/shell boundary clean (see Architecture).

---

## Architecture: shared core, three shells

One repo. Roughly 80% of the code is shared; only input, layout, and quality diverge. Do not fork the data engine.

```
/core      shared engine: Layer SDK, data integrations, proxy client,
           Cesium scene, entity/trail/interpolation, SGP4, presets, search
/shell-mobile   S25-tuned: bottom-sheet UI, touch+pen, phone quality
                defaults, geolocation "Around Me", compass mode, PWA
/shell-desktop  Linux/Windows: side-panel UI, mouse/keyboard,
                quality unlocked upward (photorealistic, 60fps, shaders)
/shell-terminal Node terminal app: braille map, keyboard/mouse, the same
                layers/cards/commands, plus a scriptable CLI (--json)
/proxy     the backbone service (see below); can also serve the built app
/bin       argus launcher: web, proxy, tui, CLI commands
```

Rules:

- **Nothing in `/core` may require a mouse, keyboard, or desktop GPU.** Mobile is the baseline; desktop unlocks upward from it. A feature that only works with a mouse belongs in a shell, not core.
- **Sensors (geolocation, orientation) are shell inputs, not core.** Core exposes "set camera to X" and "track entity Y". The mobile shell translates GPS/compass into those calls. Desktop shell never imports sensor code.
- **Capability is runtime state, not a build target.** Detect GPU limits, memory, touch-vs-pointer, network type, and screen size at load, then branch on a capability tier. Do not branch on "is mobile".
- **The terminal shell never imports Cesium.** It may use only Cesium-free core modules (each layer's `parse.js`/`format.js`, the SDK's pure helpers, `osint/`, `search/`, `net/`, `presets.js`, push sources) and must never import a layer's `definition.js`. So keep normalize/describe logic in `parse.js`/`format.js`, where every shell shares it, and keep `definition.js` to rendering config.
- **Every shell reaches feeds through the proxy.** The browser finds it at its own origin (or `VITE_PROXY_BASE_URL`); the terminal shell embeds one on loopback (or takes `--proxy`). A new upstream is a new entry in `proxy/feeds.js`, pinned to its paths; images (camera stills) get their own image-only feed. Equipment you own (an SDR receiver) uses a `localOnly` feed, which refuses any non-LAN host.

---

## The proxy (the actual backbone)

Every real feed routes through it. It is one service with six jobs:

1. **Key/secret broker.** No secret reaches the browser.
2. **OAuth2 token manager** (OpenSky): fetch, cache, refresh ~30s before expiry.
3. **CORS shim** (many feeds send no CORS headers).
4. **HTTPS terminator.** Required because mobile hard-blocks HTTP feeds, including bare-IP and local-network endpoints the browser will not auto-upgrade.
5. **Stateful AIS websocket consumer.** AISStream forbids direct browser connections; the proxy holds the connection and fans out only what each client needs. Enable permessage-deflate.
6. **Rate/budget governor** in front of every metered API (Google 3D Tiles, Shodan). This is what stops a panning session from burning a month of credits.

---

## The Layer SDK contract

Every layer, physical or internet, follows one shape:

```
fetch (poll | push | once | compute)
  -> normalize to { id, position, type, meta, velocity? }
  -> render (renderType: point | billboard | trail | raster | arc)
  -> interpolate? (movers only)
```

- New layers should be **config against this interface, not bespoke code.**
- `renderType` handles entities, raster/field overlays (weather, air quality), and threat-map arcs through the same interface. Do not build a parallel subsystem for rasters.
- **Fetch is viewport/radius-bounded from the start.** This serves performance, credit budgets, and the mobile "Around Me" query at once.
- **Clustering, viewport culling, and load-only-enabled-layers-in-view live in the interface itself.** Mandatory at this layer count, doubly so on mobile.
- **Interpolation:** render about one polling interval behind real time and tween between fixes. This is what makes 15 to 30s feed updates look smooth.
- **Satellites:** SGP4 via satellite.js, with GMST realignment to keep orbit rings locked without drift.

---

## Mobile constraints that affect code (S25 Ultra: Adreno 830, QHD+ 120Hz)

- **Set `resolutionScale` explicitly** (about 1.0 to 1.5). Do not follow `devicePixelRatio` (~3.5 to 4 at QHD+ will throttle within minutes).
- **Cap `targetFrameRate`:** 30 ambient, 60 cockpit. Do not chase 120.
- **Use `requestRenderMode`.** Render only on change; near-zero cost with static layers and a still camera.
- **Handle `webglcontextlost` / `webglcontextrestored` from day one.** Context loss is routine on Android. A full page reload is not an acceptable recovery.
- **Post-processing shaders (NVG/FLIR/CRT):** render at reduced resolution and upscale; multi-pass stacking is desktop-only. Biggest thermal risk on the phone.
- **Thermal budget ladder** (detect via rising frame-time trend; Android exposes no thermal API to the web): full quality -> drop post-processing -> drop resolutionScale -> drop to free terrain.
- **Wake Lock** for cockpit mode only. **Page Visibility** pauses poll loops and the AIS socket when backgrounded, with explicit resume.
- **Cap 3D-tile cache** (`maximumCacheOverflowBytes`, tileset `maximumMemoryUsage`).
- **Touch picking:** billboards are a few pixels; fingertips are ~8 to 10mm. Use a drill-pick radius or oversize pickable geometry, plus a movement/time threshold to distinguish tap from drag.
- **Cellular:** use the Network Information API to default to free terrain; photorealistic tiles are explicit opt-in.

---

## Cesium init gotchas

- Cesium sets `failIfMajorPerformanceCaveat: true` by default: it hard-fails (does not slow-fallback) if it only gets software rendering. On Linux (Kali / b1t), confirm `chrome://gpu` shows hardware acceleration before debugging anything else. This is pass/fail for the app starting at all.
- Serving to the phone over LAN needs HTTPS, or geolocation, orientation, and service workers silently no-op.
- Test Samsung Internet as well as Chrome.

---

## Locked decisions (do not relitigate in code)

- Terrain: Cesium free is the default; Google Photorealistic 3D Tiles are an opt-in toggle (off by default on mobile/cellular).
- History: log fixes to a bounded in-memory ring buffer now (nothing persisted to disk); the scrubber UI is a later phase.
- Presets are first-class core UX: Around Me, Sky, Surveillance, Disaster, Environment.
- Default-on layers: flights + earthquakes + one transit feed. Mobile launches into Around Me.
- Global search/fly-to is in scope, staged mid-build; it grows into the OSINT query console.
- Shodan is visualization/awareness-only, built on cached/snapshot queries, never live search-on-pan.
- Mobile is reduced-by-design (no heavy stacked shaders or full cockpit on phone).

---

## Verification discipline

Treat the feed catalog as candidates. Feed availability, terms, and rate limits change constantly. **Confirm a source's current terms at the moment you build its layer, not before.**

Verified as of the planning session (still re-check before relying on them): OpenSky (OAuth2, viewport-bound), AISStream (no browser connections, ~300 msg/s, compression mandatory from Sept 2026), NASA FIRMS (5,000 transactions / 10 min, viewport-bound), mobile mixed-content blocking, Shodan (student free Membership via .edu; search costs credits, IP lookups are free), Cesium hard-fail on software rendering, Android WebGL context loss.

Not yet verified: GreyNoise, AbuseIPDB, CISA KEV, CT logs, RIPE RIS/BGP, honeypot feeds, GTFS-RT specifics, and the remaining free feeds. Verify each at build time.

The layers ported from the reference project use the endpoints it uses live, but were built without network access: they are marked "per the reference implementation, not live-tested here" in `proxy/feeds.js` until someone runs them.

---

## Build order (each phase ships something visible)

1. Bare Cesium globe + terrain + capability-tier scaffolding
2. Proxy v1 (key broker + CORS + HTTPS terminator)
3. Flights layer (proves the pipeline) + OpenSky OAuth2 in proxy
4. Click/tap-to-track + trail + metadata card (the interaction spine)
5. Formalize the Layer SDK
6. Satellites + earthquakes
7. Presets + default state + mobile shell v1 (Around Me)
8. Cockpit mode
9. Sensor shaders (desktop-favored, mobile-gated)
10. Ships (AIS via proxy) + fires (+ radio/bikeshare if time)
11. Overpass integration (landmarks + Flock/ALPR locations + public cameras)
12. CCTV projection (hardest: camera pose estimation)
13. Shodan layer (cached queries; budget governor live)
14. Compass / point-at-sky mode
15. Global search / fly-to
16. OSINT/cyber console: threat-map arcs -> query console -> asset correlation -> CT/BGP -> terminal
17. Time scrubber UI

Post-plan (done): terminal shell + scriptable CLI, one-command run (proxy serves the app same-origin), keyless flights fallback, thermal ladder, tile-cache caps, PWA, Android standalone (Termux), and parity with the reference's keyless layers (military, transit, bikeshare, launches, cyclones, weather rasters, traffic cams, radio, cables, data centres, installations, nav sats, your own ADS-B receiver). Then the ctOS round: the owner's ctOS design system in every web shell (`core/ui/theme.css`; bar, LAYERS / VIEW / TOOLS menus, target panel, launcher, notifications, terminal, splash), one BillboardCollection per point or billboard layer with a fleet tick at the paced frame rate and a shared frame pacer (`core/scene/renderMode.js`), per-class aircraft silhouettes (3D models up close) and ctOS glyphs in one palette (`core/ui/palette.js`), selection that never moves the camera plus the blob-tracking overlay (`core/scene/trackingOverlay.js`), label overlays and the DARK basemap, and the reference's remaining guardrail-compatible features (storm cones and tracks, fire perimeters, dams, wind (Open-Meteo grid, not GRIB), GOES IR and the weather timeline, Noir / Snow / sharpen / bloom, satellite classes, Starlink dense, next pass, launch replay, 978 MHz UAT, 24 h traces, adsbdb enrichment, OSRM routing, draw and measure, share links, offline places + Photon, radio tuner, nine more camera networks, recent imagery, TomTom flow, cockpit briefing, data credits). Then parity round 2: keyboard shortcuts, the Intel HUD, clean view, orbit, contact cycling, presets that give the view back, local scenes, city landmarks, PROJECT for traffic cameras, cockpit weather, and the fixes from an independent review. Then round 6 (Phase I in `docs/AUDIT.md`, details in `docs/round6/`): Android Auto as a navigation app (`core/nav`: WHERE TO, OSRM / Valhalla / TomTom routes, traffic lights along the route, avoid highways, turn by turn) and the car's VEHICLE panel, merge nearby (SDK clustering) with tap priority and double / triple tap, fetch-once tiles with RELOAD, SETUP > LOGS instead of failure popups, proxy mirrors / queues / stale-if-error, CHP and GDELT fixes, encrypted key export / import, your own position and marker (`core/geo/selfPosition.js`), more surveillance kinds and traffic lights, camera previews, simulated traffic (labelled SIMULATED) on TomTom flow, Mapillary street photos, Shodan snapshots and InternetDB, smooth motion across all fixes. Those rounds had no network: nothing in them ran on real Cesium or a live feed. Then round 7 (Phase J, details in `docs/round7/`), the first run on real CesiumJS (headless, software WebGL) with the real proxy and live feeds: DARK as OpenStreetMap vector tiles in the ctOS palette (`core/scene/vector/`, OpenFreeMap feeds in `proxy/feeds/basemap.js`) with ctOS street names, render resolution as pixels per CSS pixel (at most 2x by default), icons that scale with zoom plus per-layer sizes and variants (`core/ui/iconPrefs.js`, SETTINGS > ICONS), Argus's own two-finger gestures with dead zones and smoothing (`core/interaction/cameraInput.js`), the session restored at launch (`core/share/session.js`), local-first search with the US Census geocoder (`core/search/`), and quieter feed logs. Then round 8 (Phase K, `docs/round8/`), after the first drive with the Play build: the car map gets location from a foreground service (`android/.../car/CarLocationService.kt`) and follows like a GPS app, a crash recorder, one compact VEHICLE strip, the phone's layers in the car (`core/share/session.js`), ctOS glyphs on the car templates and ctOS native screens; street-crossing search from the vector tiles with road-name folding (`core/search/intersection.js`, `roads.js`), WHAT'S HERE on long-press and one saved-places list (`core/places/`); every menu decluttered and the phone GPS following like a map app (`core/geo/follow.js`). Then rounds 9 to 11 (Phases L, M, N): the car's own GPS and a session-long location feed with a watchdog, AUTO / 2D / NORTH, LAYERS in groups with ICON SIZE shared with the phone, and Gemini / Google Assistant destinations and actions (`core/nav/geoIntent.js`) with nearby kinds of places from the basemap tiles (`core/search/nearby.js`). Then round 12 (Phase O): a full pass with the car first: an even arrow and a 60 fps follow view (`shell-car/motion.js`, `follow.js`), one render loop for every shell (`core/scene/renderLoop.js`), upright street names (`core/scene/streetNames.js`), the proxy answering only Argus's own pages (`proxy/lib/guard.js`) and keys behind a per-launch secret on Android, fingertip-sized phone controls. Then round 13 (Phase P): ctOS tools: SCAN with camera exposure and a node index (`core/scan/`, `core/ui/scanner.js`), the City network layer (`core/layers/citynodes`), CAMERA HOP (`core/ui/camHop.js`) and cameras counted per route. Then round 14 (Phase Q): finding places in the car: names from the map's own tiles (`core/search/localNames.js`), a list when a spoken place is ambiguous (`onlyMatch` in `core/nav/geoIntent.js`), a car search box the app never rewrites. Then round 15 (Phase R): every route timed on one clock with its lights and the fastest first (`core/nav/compare.js`), strict avoid highways, faster-route offers with TomTom traffic, even swiping with momentum (`shell-car/glide.js`), LAYERS as a panel beside the car map with HIDE / SHOW, speed limits, and phone to car destinations (`car/CarLink.kt`, `core/nav/carLink.js`). Status of everything lives in `docs/AUDIT.md`; the feature-by-feature comparison with the reference (and what is out or deferred) in `docs/COMPARISON.md`.

---

## Commands

```
npm install          # install everything (app, proxy, terminal shell)
./scripts/install-linux.sh   # Kali/Linux: deps + `argus` command + keys file
                             # + menu launchers + GPU and font checks (idempotent)
bash scripts/install-termux.sh  # Android (Termux): the whole stack on the phone

npm start            # build if stale, serve app + proxy on one origin (:8787)
npm run start:https  # same over HTTPS: open the printed LAN URL on the phone
npm run tui          # terminal version (argus tui --demo for no network)

npm run dev          # dev server (:5173, LAN via host:true); forwards /health,
                     # /feed, /tiles, /ws to a proxy on :8787 (demo data if none)
npm run dev:https    # dev server over HTTPS: required to serve the phone over
                     # LAN, or geolocation/orientation/service workers no-op
npm run proxy        # run the proxy alone (http on :8787)
npm run build        # production build to dist/ (Cesium assets copied in)
npm run preview      # serve the production build locally

npm test             # core + mobile + terminal shell tests (node --test)
npm run test:proxy   # proxy tests (relay, cors, config, oauth, ws, static, env,
                     # feed allowlists)

npm run lint         # eslint
npm run format       # prettier --write
npm run format:check # prettier --check (CI-friendly)

node scripts/make-icons.js   # regenerate the PWA icons in public/icons
```

The `argus` launcher (`bin/argus.js`, on PATH after the install script or `npm link`):

```
argus web [--https] [--open]     argus proxy [--https]     argus tui [--demo]
argus query|correlate <ip|domain|asn>    argus quakes|flights|sats|fires|geocode
argus military|storms|launches
argus route <A> <B> [--mode car|foot|bike]    argus measure <A> <B>
argus bgp|ct (streams)    argus health    (all take --json and --proxy URL)
```

Secrets come from the environment, then `.env`, `proxy/.env`, or `~/.config/argus/.env` (read by the proxy only).

Force a shell regardless of device with `?shell=mobile` or `?shell=desktop`.

---

## Deferred (do not design for these until asked)

Club/CODIS concerns: deployment model (local-first per member vs shared deployment), shared state, attribution-as-teaching. General hosting/deployment. Overpass public-instance vs self-hosted. When these come up, the working default is local-first per member (simplest key story, no shared-infra liability).
