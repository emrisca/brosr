# Brosr

[![Brosr check](https://github.com/emrisca/brosr/actions/workflows/brosr-check.yml/badge.svg?branch=main)](https://github.com/emrisca/brosr/actions/workflows/brosr-check.yml)
[![Core tests](https://github.com/emrisca/brosr/actions/workflows/core-tests.yml/badge.svg?branch=main)](https://github.com/emrisca/brosr/actions/workflows/core-tests.yml)
[![Lint](https://github.com/emrisca/brosr/actions/workflows/lint.yml/badge.svg?branch=main)](https://github.com/emrisca/brosr/actions/workflows/lint.yml)

Brosr is a room of people sharing one browser session. Cursors, opt-in Live tabs, synced
media playback and shared tab controls stay aligned across every window while scrolling stays
local. Brosr sends no video by default. A room costs about 10 KB/s per peer; a screen share
needs 2 Mbps on a bad link. (For pages that cannot sync state, see the planned opt-in
single-tab share in [docs/tab-share-plan.md](docs/tab-share-plan.md).)

A room starts in a browser Brosr picks and runs with its own profile, plus a bridge extension, a
room window and a relay. Firefox keeps full uBlock Origin, which is a Manifest V2 add-on. Brave is
the one Chromium build a room runs, because it blocks ads and trackers itself. Chrome, Edge and
plain Chromium cannot run full uBlock Origin, so a room refuses them and the setup screen says
why.

The first start of a room profile opens the browser hidden once to subscribe to the FMHY list and
two HaGeZi lists (pop-up ads, fake and scam sites). The blocker keeps them up to date afterwards.

Status: `v0.3.64` ships a signed macOS and Windows desktop app with a bundled Node.js runtime and
Rust relay (bridge `0.4.15`). Rooms run in Firefox, Zen and Brave.

## Quick start for non-developers

You do not need Node, Rust or a checkout to try Brosr. Take the build for your machine from
[the latest release](https://github.com/emrisca/brosr/releases/latest) (currently `v0.3.64`):

| Machine | File |
| --- | --- |
| macOS on Apple silicon | [`Brosr_0.3.64_aarch64.dmg`](https://github.com/emrisca/brosr/releases/download/v0.3.64/Brosr_0.3.64_aarch64.dmg) |
| macOS on Intel | [`Brosr_0.3.64_x64.dmg`](https://github.com/emrisca/brosr/releases/download/v0.3.64/Brosr_0.3.64_x64.dmg) |
| Windows, 64-bit | [`Brosr_0.3.64_x64-setup.exe`](https://github.com/emrisca/brosr/releases/download/v0.3.64/Brosr_0.3.64_x64-setup.exe) or [`Brosr_0.3.64_x64_en-US.msi`](https://github.com/emrisca/brosr/releases/download/v0.3.64/Brosr_0.3.64_x64_en-US.msi) |

The macOS build carries an ad hoc signature and no notarisation, so the first launch needs one
extra step. Move Brosr to Applications, try to open it, then allow it in System Settings,
Privacy and Security, Open Anyway. On Windows, SmartScreen says "Windows protected your PC", so
click More info, then Run anyway.

There is no Linux build yet, and no `.AppImage` to download. The release workflow builds macOS
and Windows only.

## Browser support

A room runs in its own profile of a browser Brosr starts, so a build works once the bridge
installs into it. The app lists every build it found on the machine and greys out one it cannot
use.

| Browser | Engine | Status | What works | What to know |
| --- | --- | --- | --- | --- |
| Firefox 140 or newer | Gecko | Supported | Full uBlock Origin, the bridge and a room | Release and Beta need a signed bridge. Developer Edition and Nightly load an unsigned one |
| Firefox Developer Edition | Gecko | Supported | The same, with an unsigned bridge | The lane to use for a build from a working tree |
| Zen | Gecko | Supported | The same as Firefox | The lane this repository is developed in |
| Brave | Chromium | Supported | Its own ad and tracker blocking, P-Stream and the bridge, as unpacked packs | No full uBlock Origin, because Chromium retired Manifest V2 |
| LibreWolf, Floorp, Waterfox | Gecko | Supported | Full uBlock Origin, the bridge and a room | Offered when installed, never measured here |
| Microsoft Edge | Chromium | Not supported | Nothing | No full uBlock Origin |
| Chrome for Testing, Chromium | Chromium | Not supported | Nothing | No full uBlock Origin. The CI browser lane runs Chrome for Testing only |
| Google Chrome 137 or newer | Chromium | Not supported | Nothing | No full uBlock Origin, and `--load-extension` is ignored |
| Safari and other WebKit browsers | WebKit | Blocked | Nothing | The bridge is a Gecko or Chromium add-on. WebKit runs Safari extensions only |
| Vivaldi, Opera, Arc and other Chromium forks | Chromium | Not detected | Nothing offered | Not in the browser catalogue, and nothing was measured |
| Any browser on a phone or tablet | None | Blocked | Nothing | No mobile lane. A room needs a desktop browser, a profile and an unpacked add-on |

A Firefox build older than 140 stays in the list with `Needs Gecko 140` and cannot be picked.
The bridge is a Manifest V2 add-on with a background page, and 140 is the first build it
targets.

A browser without full uBlock Origin, or Brave's own blocker, is refused even when it is installed.
The setup screen lists it with the reason and cannot pick it. The three Gecko forks are found and
offered, and no run in this repository covers them, so treat that group as untested in practice.

The blocker, the install path and the remote protocol differ by engine. The protocol, the
relay, the clock, the cursor overlay and the media policy do not. [docs/engines.md](docs/engines.md)
compares the two lanes side by side.

## How a room fits together

```mermaid
flowchart LR
  user(["User"]) --> app["Tauri app<br/>React setup"]
  app -->|"one JSON line per command"| host["host/cli.mjs<br/>detect, prepare, start"]
  host -->|"builds the profile and opens"| hostBrowser["Host browser<br/>bridge extension, room tab"]
  host -->|"starts for a LAN room"| relay["Relay<br/>axum, one table per room"]
  hostBrowser <-->|"sealed frames over WebSocket"| relay
  relay <-->|"sealed frames over WebSocket"| peer["Peer browsers<br/>bridge extension, same invite key"]
  hostBrowser -.->|"invite link, key in the fragment"| peer
```

The app never draws the room. It asks `host/cli.mjs` to build a room profile, start the relay
and open the host browser, then it reads and changes room settings through the panel command.
Every browser in the room holds one WebSocket to the relay. Frames are sealed with the key from
the invite fragment, so the relay forwards bytes it cannot read.

A tab someone shares is offered, never forced. The landing page's Live tabs section is the
single source of truth for offers, grouped dynamically by the person hosting each tab (`Host`
or `Member`) with live playback badges and in-place title updates. A peer opens a copy by
choice, a joined row offers Stop, and closing or stopping it leaves the sync without closing
anyone else's tab. Anyone holding a shared tab can play, pause or skip (`-10s` / `+10s`). Only
the person who shared it can change the video or source. Late joiners sync to the live playhead
automatically. Scrolling always stays local. The room panel lists stopped copies, and Resume
puts that same tab back in the room. [docs/sync.md](docs/sync.md) has the layer detail.

## What the repository holds

| Path | Contents |
| --- | --- |
| `docs/` | The design, split by subject. [docs/README.md](docs/README.md) is the index. |
| `core/` | The shared room code: protocol, clock, drift policy, media adapter, cursor overlay, input guards and the client. It holds no socket and no browser API. |
| `bridge/` | The room extension: background script, content script and room panel. `zen/package.mjs` builds the Firefox XPI and the Chromium folder. |
| `host/` | The room lifecycle: detect a browser, build a profile, run the relay, open the browser, and answer one JSON line per command. |
| `app/` | The Brosr desktop app. A Tauri window with a React interface (tailnet room discovery, friends & invite lobby, host/guest room controls, seasonal themes and in-place updates) that drives `host/cli.mjs` and bundles `resources/node/` and `resources/relay/` in releases. |
| `spike/` | The M0 harness and the M1, M3 and M4 checks. It downloads its own Firefox. |
| `zen/` | The older Zen lane: profile setup, the live window and the legacy docked panel. |
| `relay/` | The Rust axum relay. Full parity with `spike/relay.js`: per-room WebSocket fan-out with empty-room eviction, `/health`, `/stats`, `/status`, HTTP `Range` media serving under `/media/*`, landing and room apps (`/`, `/canvas`, `/notes`, `/chess`), token/loopback-guarded `/docs`, and fixtures. Packaged inside desktop releases under `resources/relay/`. |
| `space/` | The small room directory server behind `/space/*`: saved rooms, previews and appearance. See the [self-hosting guide](docs/self-hosting-relay.md). |
| `labs/align/` | The offline copy alignment lane: measure the offset between two copies of a film and write it for the room. |
| `docs/m0-results.md` | What the M0 spike measured. |
| `assets/` | The Brosr app icon. `brosr-icon.svg` is the source, and `node assets/render-icon.mjs` draws the 1024 pixel `brosr-icon.png` from it. The 16 to 256 pixel copies feed the extension manifest and the app surfaces only. `node assets/icons.mjs` rebuilds the copies and `brosr.ico`. `assets/windows-shortcut.ps1` writes a Windows shortcut and tile from that ICO. |

## Host a dedicated relay

Brosr tries the Compaq relay when you start a room, then starts a local relay if
the secure WebSocket cannot connect within 650 ms. The
[self-hosting guide](docs/self-hosting-relay.md) covers Docker, Caddy and relay overrides.

## Check the core

`core/` has no dependencies. It runs in Node and in a content script.

```bash
cd core
npm test
```

The suite covers protocol encode and decode, the clock estimator, the drift controller, the
overlay, the room state and the input guards.

The host lifecycle and relay parity suites run with it in one pass from the repo root:

```bash
node --test core/test/*.test.mjs host/test/*.test.mjs spike/relay.test.mjs
```

To run the desktop shell's Rust unit tests or verify the Rust axum relay:

```bash
cargo test --manifest-path app/src-tauri/Cargo.toml
```

See [relay/README.md](relay/README.md) for the relay's unit tests and parity checks.

## Check the landing links

The Watch directory in `landing/index.html` mirrors the starred FMHY sites in Stream
Aggregators and Anime Streaming. P-Stream forks sit in Stream Aggregators, so the
check compares them with that group. The check fetches the current FMHY source and
compares every name and URL:

```bash
node scripts/check-fmhy-links.mjs
```

It prints the count for each group and exits nonzero when a link is missing, extra or
changed. Point it at a saved copy with `--source=.runtime/fmhy-video.md`. The check also
runs every Monday from `.github/workflows/fmhy-links.yml`.

## Run a room

The Brosr app sets up a room and opens it. It is a Tauri window with a React interface, and
it calls `host/cli.mjs` for every step.

```bash
cd app
npm install
npm run tauri dev
```

The app finds the Firefox and Brave builds on the machine. Pick one. The app builds a separate room
profile, installs the blockers and the bridge, then starts the relay and opens the browser
on the room. The panel is the extension's own popup, so it draws inside the browser window
and never in one of its own. The toolbar icon and the room shortcut open it.

### Panel check, 14 November 2026

Both lanes passed on this machine. The Chromium lane ran on Brave, because Chrome 137 and later
refuse `--load-extension`.

| Build | Result |
| --- | --- |
| Brave 156.1.98.63 | The lane loaded the unpacked build and read a live dataset with `socket: 1` from the room page. The relay counted one peer. |
| Zen 1.24.1b | The lane installed the XPI and read a live dataset, then read the panel in a tab. The panel reported `live`, a 14.13 contrast, the invite link and the shared tab list. |

The toolbar opens the panel as an anchored popup in both engines, declared as `default_popup` in
the Gecko manifest and in the Chromium one. The panel page names its surface in the URL, so one
stylesheet sizes the popup and fills a tab. No code opens a window outside the browser. A popup
needs a click, so the host and the app name the toolbar icon and the chord instead of offering a
button.

The Chromium lane needs no extra package, because Node ships a WebSocket client:

```bash
node zen/check-chrome.mjs
```

A host alone on 14 November 2026 read `0` in the header and `Brosr room · 0` in the title. It
also read `No peers in this room yet.` in the list.

The host answers one JSON line per command, so the same steps run without the app:

```bash
node host/cli.mjs detect
node host/cli.mjs start --browser=zen --name=Host
node host/cli.mjs status
node host/cli.mjs stop
```

`zen/live.mjs` is the older Zen lane. It builds the same profile, opens Zen on a room and
docked the legacy panel:

```bash
node zen/live.mjs --room=demo
```

It leaves the browser and the relay running and writes `zen/.runtime/live.json`.
`--bridge=built` runs the unsigned build in `zen/.runtime/bridge.xpi`, and `--no-configure`
skips the add-on pass on a throwaway profile. `zen/README.md` has the detail.

## Make a release

The app updates from GitHub releases. Pushing a `v*` tag starts `.github/workflows/release.yml`,
which verifies the tag matches the app manifests, builds and signs macOS (Apple silicon and Intel)
and Windows (NSIS `.exe` and `.msi`) bundles with a bundled Node.js runtime and `brosr-relay`,
keeps the release as a draft until every platform succeeds, attaches a combined `latest.json`, and
publishes the release atomically. `.github/workflows/release-cache.yml` keeps the Rust and npm
dependency caches warm on `main` so tag builds restore precompiled crates.

1. Bump the version in every manifest and commit it:

   ```bash
   cd app
   npm run release <version>
   ```

   The script writes `app/package.json`, `app/package-lock.json`,
   `app/src-tauri/tauri.conf.json`, `app/src-tauri/Cargo.toml` and `app/src-tauri/Cargo.lock`,
   then prints the commit, tag and push commands.
2. Commit, tag and push the release:

   ```bash
   git commit -m "Release <version>"
   git tag -a v<version> -m "Brosr <version>"
   git push origin HEAD v<version>
   ```

3. Wait for the `Release` workflow. Once all three platform jobs finish, the `updater` job builds
   `latest.json`, uploads it, and flips the draft release to published.

The app reads `releases/latest/download/latest.json` on start, every six hours after that, and on
demand from Settings. A newer version opens the update popup. Before installing, the app pauses
background host polls and stops the active room and detached invite lobby so in-place replacement
succeeds cleanly on Windows and macOS, then restarts into the new build.

The signing key pair lives in `.secrets/brosr-updater.key`, which git ignores. The
repository secret `TAURI_SIGNING_PRIVATE_KEY` holds the same key. The key has no
password, so the password input stays empty. Back the key up. A lost key means an
installed app cannot accept the next release.

## Run the spike

The harness needs Node and ffmpeg. It downloads Firefox Nightly and uBlock Origin into
`spike/.runtime/`, encodes a 120 second test clip, starts a relay on `127.0.0.1:8787` and
writes `spike/results.json`.

```bash
cd spike
node run.mjs
```

`--only=ad,bidi,media,room` runs a subset of the checks. `--soak=3600` runs the one hour
reconnect soak. A full run takes about four minutes. The download in `run.mjs` is a Windows
build, so macOS passes a binary instead with `--firefox=<path>`.

The `.runtime` directory stays out of git, because a run rebuilds it.

## What a room cannot do

| Case | Why |
| --- | --- |
| Netflix, Disney+ and Prime Video | The DRM layer controls the media pipeline, so a script cannot set the playhead. See [docs/tab-share-plan.md](docs/tab-share-plan.md) for the planned single-tab share fallback. |
| Identical pixels | Each person renders the page on their own machine, so a different window size gives a different layout. See [docs/tab-share-plan.md](docs/tab-share-plan.md) for the planned single-tab share fallback. |
| One shared login | Each person signs in on their own copy. Cookies never cross the relay. |
| Relayed clicking or typing | The room copies intent, not raw DOM input. Room apps sync their own state through app messages, so another person cannot click or type in your browser. |

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers the dev setup, the spike, the good first issues and
what a pull request needs. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) sets the tone for issues
and reviews.

## Where to read the detail

- [docs/README.md](docs/README.md) indexes the design, one file per subject.
- [docs/design.md](docs/design.md) states what works per use case and what a room cannot do.
- [docs/engines.md](docs/engines.md) compares the Gecko and Chromium lanes side by side.
- [docs/sync.md](docs/sync.md) covers the layers, the protocol and the media policy.
- [docs/tab-share-plan.md](docs/tab-share-plan.md) plans an opt-in single-tab screen-share fallback when state sync is impossible.
- [docs/privacy.md](docs/privacy.md) states what stays sealed, what the relay sees, and what never crosses it.
- [docs/milestones.md](docs/milestones.md) tracks M0 to M8 with the as-built notes.
- [core/README.md](core/README.md) explains the modules and the five rules the code depends on.
- [relay/README.md](relay/README.md) documents the Rust axum relay routes, env vars, and parity proofs.
- [spike/README.md](spike/README.md) records the last run and the findings that changed the code.
- [docs/m0-results.md](docs/m0-results.md) summarises the M0 measurements.
