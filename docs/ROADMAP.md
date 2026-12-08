# Roadmap: native apps and user-owned storage

Spitifo is going from a local web app to installable apps for **PC and Android**
that work on their own, with no central server. Each user keeps their music on
their own device by default and can connect their own cloud storage.

Decided on 2026-10-15.

> **History up to #55.** The session-by-session plan below stops at session 30 (#55, first run). Later work is recorded in the [pull requests](https://github.com/asormar/spitifo/pulls?q=is%3Apr+is%3Amerged) and in the [release notes](https://github.com/asormar/spitifo/releases); this file is not updated with it.

## Guiding decision: one backend everywhere

The engine (FastAPI + yt-dlp + ffmpeg) is Python and cannot run inside a browser
or a PWA. Instead of rewriting it per platform, **the existing backend ships inside
each app**, and the React UI talks to it over `localhost`, exactly as it does today.

| Platform | Shell | Backend |
| --- | --- | --- |
| PC (Windows first) | Tauri | PyInstaller build, run as a sidecar process |
| Android | WebView / Capacitor | Embedded Python via Chaquopy |

One codebase to maintain. The risky part was Android, which is why session 1 was
a feasibility spike. It passed: see
[ADR 0001](adr/0001-android-embedded-python.md).

### Rejected alternatives

- **Central server:** the maintainer would have to run storage and compute for
  everyone, YouTube blocks yt-dlp from datacenter IPs, and a public downloader
  carries legal risk.
- **The user's PC as the server for the phone:** simple, but the phone would only
  work while the PC is on.

## Sessions

### 1. Android feasibility spike (go / no-go) — done: go with Chaquopy

Result and measurements in [ADR 0001](adr/0001-android-embedded-python.md).

- **Goal:** a throwaway APK that searches and downloads a song with yt-dlp and
  ffmpeg running inside the app, on a real phone.
- **Measure:** APK size, download speed, and whether downloads survive the screen
  turning off.
- **Plan B if Chaquopy fails:** `youtubedl-android` (what Seal uses), porting the
  search and matching logic to Kotlin or TypeScript.
- **Deliverable:** a written decision: Chaquopy, plan B, or drop native Android.

### 2. Deep exploration: connectors and storage (research only, no code) — done

Result in [ADR 0002](adr/0002-user-owned-storage.md): Google Drive preferred,
OneDrive as fallback, Dropbox rejected for now; the library index lives in the
user's storage; the `Storage` port is defined there.

Questions it answered:

- **Providers:** Google Drive, OneDrive, Dropbox, Cloudflare R2 / Backblaze B2,
  WebDAV / Nextcloud. Free quota, API limits and app-registration requirements
  for each (e.g. Dropbox's 500-user development limit; whether Google's
  `drive.file` scope avoids app verification).
- **OAuth with PKCE per platform:** redirect handling in Tauri (loopback) and
  Android (app links / custom scheme); secure token storage (OS keychain,
  Android Keystore).
- **Streaming without downloading:** temporary links, HTTP range requests for
  seeking, Drive via a service worker that adds the auth header.
- **Library index:** where the track list lives when files are in the cloud
  (e.g. an index file inside the user's own storage, which also enables
  multi-device sync).
- **Upload path:** backend or client.
- **Offline cache:** what is kept and when it is evicted.
- **Failure modes:** expired token, quota full, no network.
- **The `Storage` port:** the interface every connector implements.
- **Deliverable:** an ADR with the interface, the first provider and the risks.

### 3. Make the backend embeddable — done

Backend on Starlette, `python -m backend.app` with a free port and a
`SPITIFO_READY` line, per-launch secret, injectable ffmpeg and yt-dlp locations,
retries on transient YouTube errors, `original` without re-encoding and M4A
faststart. The updater that downloads new yt-dlp versions moved to session 9;
only the loading hook (`SPITIFO_YTDLP_DIR`) is done.


- Per-platform library path, free port instead of a hardcoded 8000, injectable
  ffmpeg path.
- yt-dlp updatable without shipping a new app version (YouTube breaks it several
  times a year).
- Health endpoint so the shell knows when the backend is ready.
- Apply whatever session 2 decides about the library.
- From session 1:
  - Port `main.py` from FastAPI to Starlette: pydantic-core has no Android build.
  - Keep the package importable without the HTTP layer.
  - Retry yt-dlp downloads automatically on transient errors such as HTTP 403.
  - Keep YouTube audio unconverted when the format is `original`.
  - Serve correct MIME types without a system MIME database.
- From session 2:
  - Require a random per-launch secret on every backend request: any app on the
    phone can reach `127.0.0.1`.
  - Add `-movflags +faststart` to the M4A encoder so playback starts without
    fetching the end of the file.

### 4. Desktop app (Windows first) — done

Tauri 2 shell in `desktop/`, built with `desktop/build.ps1`. It starts the
PyInstaller backend (one-folder build, so no unpacking on every launch) with a
per-launch secret, waits for `SPITIFO_READY` and points the window at the
backend. A Windows job object kills the backend if the shell dies. The NSIS
installer (per-user, 67 MiB) works on a PC without Python or ffmpeg; the
library goes to `Music\Spitifo`.

- Tauri shell that starts and stops the backend sidecar.
- A `.exe` installer that works on a PC without Python.
- ffmpeg is BtbN's LGPL shared build: ffmpeg and ffprobe load the same DLLs,
  which took the installer from 87 to 67 MiB.
- Left for later: code signing, which belongs with the release work in
  session 9.

### 5. Android app — done

Native WebView shell in `android/` (Kotlin, no Capacitor), built with
`android/build.ps1`. The process starts the unmodified backend with Chaquopy
on a free port with a per-launch secret. A `dataSync` foreground service runs
only while downloads are in flight. The library goes to `Music/Spitifo` and is
added to MediaStore after each batch. YouTube's "Share" menu opens the
search. The signed release APK is 56.9 MB. Findings in the
[ADR 0001 update](adr/0001-android-embedded-python.md#update-2026-10-17-session-5).

- Trimming ffmpeg was dropped: the executables load 70.9 of its 74.5 MB.
- Left for later:
  - A failed search (e.g. no network) shows "nothing found" instead of an
    error.
  - uvicorn's access log writes the per-launch secret to logcat on the
    bootstrap request.
  - The download notification shows no progress.

Planned scope:

- UI in a WebView / Capacitor, backend from session 1.
- Foreground service so downloads continue with the app closed, permission to
  save into the Music folder, signed APK.
- From session 1: start the foreground service per download (without it the
  network is cut when the screen turns off), ship ffmpeg from the
  `youtubedl-android` artifact, and trim its payload to the libraries it loads.
- Share target: Spitifo appears in YouTube's "Share" menu and receives the link.

### 6. `Storage` port and `Local` adapter — done

`backend/app/storage/` holds the port and `LocalStorage`; downloads finish in a
temporary folder and enter the library through `put_file`. The API speaks keys
(`Artist/Artist - Title.mp3`) instead of host paths, and `/api/audio` answers
`Range` with `206`, which the player uses to seek. Contract tests run against
every adapter. Details in the
[ADR 0002 update](adr/0002-user-owned-storage.md#update-2026-10-17-session-6).

- Verified in the browser (playback and seeking) and with the Android build;
  not yet on the phone, which was not connected.

Planned scope:

- Refactor so all file access goes through the port, with no visible change.
- Contract tests against the port that every future connector must pass.
- Keys relative to the library root replace absolute paths in `/api/library` and
  `/api/audio`; `/api/audio` answers range requests itself.

### 7. First connector and the "Connect service" screen

In progress on `feat/cloud-connector`. Done so far: the provider-neutral pieces
in `backend/app/cloud/` (OAuth with PKCE and a loopback receiver, DPAPI token
store, offline audio cache, `index.json` with conditional writes) and the PC
benchmark (`python -m backend.app.cloud.bench`). **Google Drive won**: it met
every target on the PC and on the Pixel over Wi-Fi, 5G and 4G, and the Android
sign-in survives a restart without UI. Numbers in the
[ADR 0002 update](adr/0002-user-owned-storage.md#update-2026-10-17-session-7-google-drive-is-the-first-connector).
The Drive adapter (`backend/app/cloud/drive.py`, one index file per device)
and streaming through `/api/audio` are done and were checked against a real
Drive on the PC: download, upload to `Spitifo/<Artist>/`, play from Drive.
Enabled with `SPITIFO_STORAGE=google` after
`python -m backend.app.cloud.connect google`.
The "Connect service" dialog (two cards plus the Drive quota bar) signs in
from the UI with no environment variables: OAuth clients come from
`backend/app/cloud/oauth_clients.json` (gitignored) and the choice persists in
`storage.json`. Checked against a real account on the PC.
On Android the host signs in natively: `DriveAuth.kt` gets a `drive.file`
token from `AuthorizationClient` and pushes it into `StaticTokenSource`
(`backend/app/cloud/android.py`), refreshing it silently on start, on resume
and every 50 minutes; no OAuth client file ships in the APK. The library
auto-advances to the next row and prefetches it into the audio cache
(`POST /api/prefetch`). Both were checked on the Pixel against a real Drive:
sign-in from the dialog, a download uploaded from the phone, and the next track
playing from the cache with no request to Drive.
Next: merging the branch. The release build still needs an Android OAuth client
registered for the release signing certificate's SHA-1.

- Starts with a benchmark of Google Drive (OneDrive was the fallback and was
  never needed): time to first audio, stalls, seeking, and Android sign-in.
  Drive met the targets in ADR 0002.
- Connect, upload, the `index.json` library index, stream through the backend,
  prefetch and offline cache, disconnect.

### 8. Remaining connectors

OneDrive was attempted and dropped on 2026-10-18: Microsoft requires an Entra
tenant to register an app for personal accounts, and the maintainer could not
open one (the Azure sign-up was rejected). That attempt still paid off: the
provider-neutral `CloudStorage` base (`backend/app/cloud/base.py`) was extracted
from the Drive adapter, so a future connector only implements the provider hooks
(the file operations, upload, streaming, trash, quota and `describe`) plus its
OAuth provider.

**Google Drive is the only connector for now.** Dropbox and WebDAV remain
options if a second connector is ever needed.

### 9. Release and maintenance — done

[v0.1.0](https://github.com/asormar/spitifo/releases/tag/v0.1.0) was published
on 2026-10-18 from the tag build: the Windows installer, the APK and
`SHA256SUMS.txt`.

- `.github/workflows/release.yml` builds the Windows installer and the release
  APK on each `v*` tag and opens a **draft** GitHub release with both files and
  `SHA256SUMS.txt`; `workflow_dispatch` is a dry run that only uploads
  artifacts. The APK job fails unless the APK is signed with the certificate the
  Android OAuth client is registered for. `.github/workflows/test.yml` runs the
  offline suite and the frontend build on pushes and pull requests.
  `scripts/set_version.py` writes the tag's version into the five files that
  carry it. Secrets and the release steps are in [release.md](release.md).
- The desktop bundle now includes `oauth_clients.json` (it was missing, so Drive
  would have been "not configured" in the installer), and the APK excludes it.
- yt-dlp updates itself: on start, in the background and at most once a day,
  `backend/app/ytdlp_update.py` reads the latest tag from the
  `github.com/yt-dlp/yt-dlp/releases/latest` redirect (the API's 60 requests an
  hour per IP is too tight), downloads the official zipapp, checks it against
  the release's `SHA2-256SUMS` and records it in `current.json` under the data
  dir. The next start loads it, unless the bundled yt-dlp is newer or the zip
  does not import. `SPITIFO_YTDLP_AUTOUPDATE=0` turns it off. The checksum comes
  from the same release, so it guards against corruption, not against a
  compromised GitHub account; yt-dlp's GPG signature is not checked.

- Not on Google Play: its policy does not allow YouTube downloaders.

### 10. Hardening: YouTube's bot check, yt-dlp's signature and cleanup — done

Tackles the open risks that need no new toolchain, before building more on top.

Released as [v0.2.0](https://github.com/asormar/spitifo/releases/tag/v0.2.0). The auto-updater verifies
`SHA2-256SUMS.sig` against yt-dlp's pinned signing key with a pure-stdlib
OpenPGP check; QuickJS-ng 0.17.0 ships in both apps (pinned by SHA-256) and
yt-dlp gets it through `SPITIFO_QJS`, with `android_vr` and `web_embedded` as
fallback clients; an imported `cookies.txt` is used only to retry once when
YouTube shows its bot check. PO-token providers were ruled out: they need
Node 22 and native modules, impossible on Android and about 92 MB on Windows.
Checked on the Pixel with the debug APK: QuickJS runs from the app's native
library directory and a YouTube download completed and uploaded to Drive. The
merged branches and the `android-spike/` build output were deleted.
The v0.2.0 tag build was then checked on both devices: the release-signed APK
signs in to Drive interactively (so the Android OAuth client matches the
release certificate) and downloads from YouTube with QuickJS; the Windows
installer downloads from YouTube, uploads to Drive and streams the result.

- **YouTube's bot check.** Give yt-dlp the user's cookies when YouTube answers
  "Sign in to confirm you're not a bot": decide how each app supplies them
  (`--cookies-from-browser` on Windows; a cookies file or a sign-in WebView on
  Android) and keep them out of logs and of the synced library.
- **yt-dlp's signature.** The auto-updater only checks `SHA2-256SUMS` from the
  same release, which guards against corruption, not against a compromised
  release. Verify yt-dlp's signature over the sums (`SHA2-256SUMS.sig`) with
  its public key pinned in the app before loading a downloaded version.
- **Cleanup.** Delete the merged local branches (`feat/cloud-connector`,
  `refactor/cloud-base`) and decide what to do with the untracked
  `android-spike/` folder.
- Smoke-test the published release on the PC and the Pixel, including Drive
  sign-in from the release-signed APK.

### 11. Smaller and signed binaries — done, except code signing (parked)

- **Audio-only ffmpeg — built and published as `ffmpeg-9.0.2-audio-1`.** `scripts/ffmpeg/build.sh`
  compiles ffmpeg 9.0.2 and LAME 3.100 with `--disable-everything` and an
  allow-list of what Spitifo uses: audio conversion to mp3 and m4a, audio
  extraction, and stream-copy merging of video and audio. The binaries are
  statically linked, about 4 MB each for Windows and Android arm64, with no DLLs.
  `scripts/ffmpeg/smoke.sh` runs the real command lines (the app's and yt-dlp's)
  against small committed samples; it found that the mp4 muxer needs the VP9
  decoder to write a VP9 stream. The `ffmpeg` workflow builds both targets,
  runs the smoke test on Linux and Windows and publishes the zips as a release;
  `scripts/ffmpeg/release.properties` pins the published tag and hashes.
  Measured with the real builds: Windows installer 70.1 MB to 23.1 MB, release
  APK 56.9 MB to 29.5 MB. A full download through the app (mp3, and a VP9 1440p
  plus AAC mp4 merge) worked with the trimmed ffmpeg on Windows and on the
  Pixel. The installer and the APK download the
  published zips, pinned by SHA-256 in `scripts/ffmpeg/release.properties`.
- **Code signing — parked.** SignPath Foundation was the only free option that
  fit (see [code-signing.md](code-signing.md)) and the project applied on
  2026-10-19. It was declined on 2026-10-19: the program wants external signs of
  adoption (stars, forks, contributors, articles, discussions) and the project
  was 18 days old. Releases ship unsigned. The signing steps in the release
  workflow stay in place, gated on `SIGNPATH_ORGANIZATION_ID`, so reapplying
  later (or switching to a paid SignPath plan or a Certum certificate) only
  needs the account, the secret and the variable.

### Three modes: Download, Listen and Discover

Decided on 2026-10-19: instead of a separate companion app, Spitifo becomes one
app with three modes: **Download** (what exists today), **Listen** and
**Discover**. One app keeps a single backend, a single OAuth registration and a
single library. Listen comes first (sessions 12–20), then Discover (21–24).

Each session is small enough for one conversation and ends merged into `main`
with the app still working.

The mode switcher was picked from ten interactive mockups: a bottom tab bar on
phones and an icon rail on the PC, with swipeable pages as an option on phones.

### Speed, motion and size are features

Decided on 2026-10-19: navigation has to feel instant and animated, and the app
must not grow without a reason as features land.

- **Budgets** (session 12 measures the starting point and fixes the numbers):
  time from launch to a usable screen, time to switch modes, time from a tap to
  visible feedback, frame rate while scrolling the library and during
  animations, JavaScript and CSS bundle size, installer size and APK size.
  Starting targets to check against the measurements: a mode switch under
  100 ms, feedback on a tap under 50 ms, 60 frames per second.
- **Guard rails in CI:** the test workflow fails a pull request that pushes the
  frontend bundle over its budget; the release workflow does the same for the
  installer and the APK. Raising a budget is a deliberate, reviewed change.
- **Motion rules:** animate only `transform` and `opacity`, keep interactions
  interruptible, and honour `prefers-reduced-motion`.
- **Recurring reviews:** after every few feature sessions comes a session that
  only removes weight and slowness: sessions 20 and 24 so far, and one more
  after every three or four feature sessions from then on.

### 12. Speed and size baseline — done

Measured on v0.3.0 and written down, with the budgets and how to repeat every
measurement, in [performance.md](performance.md). The size checks run in CI.
What it found, slowest first:

- **The library list is the bottleneck.** `/api/library` reads every file's
  duration on every call, with no cache: 4.2 s for 300 tracks on the Pixel
  (through FUSE) and 0.75 s on the PC. With 300 tracks the drawer takes
  260–400 ms to open and scrolls at 25–50 fps, because every row is rendered
  at once and the drawer animates `grid-template-rows`.
- **Python is not the problem.** The backend is ready 0.44 s after launch on
  the Pixel; on the PC the frozen sidecar needs 1.0 s (yt-dlp is already
  imported lazily). With Drive as the library, the network listing (~2.5 s)
  dominates.
- Taps and in-page mode switches already meet their budgets (13–19 ms).
- Two bugs found on the way: upgrading the Windows app leaves the files of the
  previous release behind (157 MB of old ffmpeg DLLs), and on Android the first
  `/api/library` can answer 503 before the Drive token arrives and is never
  retried.

The plan as written:

- Measure the budgets above on the PC and on the Pixel, with the release
  builds, and write them down in `docs/performance.md` with how to repeat each
  measurement.
- Find where the start-up time goes: the backend's cold start (Chaquopy on
  Android, PyInstaller on Windows), Python imports such as yt-dlp, and the
  first `/api/library`.
- Add the bundle size check to the test workflow and the installer and APK
  checks to the release workflow.
- Measures and adds checks only; the fixes go to the sessions below.

### 13. Split the frontend into modules — done

`main.jsx` is now an entry of 21 lines, and the UI lives in `app/` (the shell:
header, library drawer, settings dialog), `download/`, `player/`, `settings/`
and `shared/`, each with the stylesheets it owns. What changed, measured with
`ui.mjs` on the PC against `main` in the same installed app (medians, 300
tracks):

- **Start-up got faster.** The first script went from 307 KiB to 209 KiB, so
  `/api/library` is requested 87 ms earlier (276 → 188 ms), the first paint
  comes at 444 ms instead of 468 ms and launch to usable is 2.88 s instead of
  2.99 s.
- **The download view, the library and the settings dialog are separate
  chunks.** The download view loads in parallel with the first render; the
  library and settings load when the app is idle, so opening them stays a
  synchronous update in the click, as before.
- **No visible change.** The computed style and position of every element
  match the old build in four states (start, results, library open, settings
  open) on a phone and a desktop viewport, and the stylesheets concatenated in
  import order are byte for byte the old `style.css`.
- Taps, mode switches, the library drawer and its scroll are unchanged (within
  run-to-run noise). All JavaScript together grew 1.0% (chunk overhead), well
  under its budget.
- **On the Pixel, heat outweighed the split.** The build measured second in
  each pair was always slower (thermal throttling), in both orders; with the
  order alternated and the CPU throttled 4× on the PC, the split opened the
  library as fast as before or slightly faster. Details and the method in
  [performance.md](performance.md).

The plan as written:

- `frontend/src/main.jsx` holds the whole UI in 4,376 lines. Split it into
  `shared/`, `download/` and `player/` modules, and `style.css` alongside.
- Each mode becomes its own lazily loaded chunk, so a mode's code is not parsed
  before it is opened.
- No visible change, and no budget from session 12 gets worse.

### 14. A single playback engine — done

`player/engine.js` owns the only `<audio>`, the current track and a queue;
library rows, result previews and the mini-player are views of it
(`useEngine`, a `useSyncExternalStore` hook whose selectors return primitives,
so only the playing row repaints on `timeupdate`). What changed:

- **One `<audio>` instead of one per row.** The element is created on the first
  play, outside the DOM; the library drawer renders no media elements.
- **The queue is the library without videos**, copied when a row starts. Auto
  advance now skips videos instead of stopping on them, and reloading the list
  never interrupts what is playing. A preview is a queue of one.
- **Prefetch moved into the engine** and only fetches the next library track.
  Measured in the browser against the user's Drive library: a prefetched or
  cached track is playing 24–50 ms after the tap; an uncached one took 1.0 s,
  the network time of Drive (unchanged, the backend was not touched).
- **Previous and next** in the mini-player (previous restarts the track after
  3 s). Media Session gained previous, next, ±10 s seeks and the position
  state, so the lock screen and the PC's media keys get the same controls.
- Opening a video pauses the engine and hides the mini-player while the video
  is open, as before.
- One behaviour change: a paused track no longer keeps its position when
  another one starts.
- Frontend unit tests (Vitest, 20 tests of the engine with a fake `Audio`) run
  in the test workflow. All JavaScript is now 2.9% over the session 12
  baseline (1.0% after session 13), within its budget.

The plan as written:

- Today each library row owns its own `<audio>` and auto-advance looks for the
  neighbouring row's element. Replace that with one engine that owns the only
  `<audio>`, the current track and a queue.
- Library rows and the mini-player become views of the engine; prefetch of the
  next track moves into it.
- Keeps the playback rules in ADR 0002: local first, prefetch the next track,
  stream from the first bytes, range requests for seeking. Goal: playback
  starts in under a second and never stalls.
- Media Session API, so the phone's lock screen and the PC's media keys control
  playback.

### 15. App shell: mode switcher and Settings — done

The app now has three modes, Download, Listen and Discover, plus a Settings
screen. What changed:

- **Navigation:** a bottom tab bar under 720 px and an icon rail on the left
  from 720 px. Settings opens from a gear in the phone header and at the
  bottom of the rail. The rail keeps an empty area under the modes for the
  playlists of session 19.
- **Instant switching:** a mode mounts the first time it opens and is then only
  hidden (`hidden` + `inert`), so search results, the library drawer and the
  player survive; each screen keeps its own window scroll position. Every mode
  is its own chunk, and the next likely mode and Settings preload when the app
  is idle. A switch costs under 3 ms of script and layout in the browser.
- **URL and back button:** the mode lives in `?view=` (replaced, so switching
  modes adds no history). Settings pushes one entry, so Android's back button
  closes it; Escape does too. Search keeps using `?mode=` and `?q=`.
- **Settings** replaces the storage dialog: Storage, YouTube cookies and an
  Interface section whose first option switches phones from the tab bar to
  swipeable pages (stored on the device). A swipe never starts in an area with
  its own horizontal gesture (`data-no-swipe`, sliders, the drawer, the
  mini-player, the video).
- The library drawer stays in Download until session 17: its button and the
  mini-player's reveal button switch to Download first. The mini-player stays
  above the tab bar on phones and centred right of the rail on the PC.
- Listen and Discover are empty screens that say what is coming.
- The navigation icons are inline SVGs with the two weights they use: the
  Phosphor components carry all six weights (GearSix alone is 9 KB) and would
  have pushed the first script over its budget. The first script grew from
  221 to 233 KB; all JavaScript is 330.8 KiB of its 332 KiB budget and CSS
  56.3 of 56.6 KiB, so session 16 starts with almost no room.
- Mode switch timing with `ui.mjs` in the installed app is still to be taken.

The plan as written:

- Bottom tab bar on phones, icon rail on the PC; the rail leaves room for
  playlists below the icons. The mini-player stays visible across modes.
- Built for instant switching: a mode stays mounted once opened, so coming back
  keeps its scroll position and data; the next likely mode is preloaded while
  the app is idle.
- A Settings screen that takes in the storage dialog and the YouTube cookies,
  plus an Interface section whose first option switches phones from the tab
  bar to swipeable pages. Swipes must start outside areas with their own
  horizontal gestures, such as the genre map in Discover.
- Listen and Discover start as empty screens.

### 16. Motion system — done

Every animation now comes from one set of tokens, and switching screens
animates. What changed:

- **Tokens** in `shared/tokens.css`: five durations (`--t-press` 120 ms,
  `--t-quick` 180 ms for colour, hover and every exit, `--t-enter` 240 ms,
  `--t-move` 360 ms for indicators and drawers, `--t-scene` 550 ms for the
  theme curtain), three curves (`--ease`, `--ease-io`, which was
  `--ease-drawer`, and `--ease-spring`) and `--stagger` (30 ms). The twenty-odd
  raw durations in the stylesheets now use them; what is left raw is loops,
  waits such as the toast hold and delays under 100 ms.
- **Keyframes:** twenty became eleven. `rise`, `pop` and `leave` take their
  distance or scale from `--rise`, `--pop` and `--leave`, registered with
  `@property` without inheritance so a value set on a container never reaches
  its children.
- **Mode switch:** `app/screenSwap.js` runs every screen change (modes,
  Settings, the back button, swipes) through a View Transition. Only the
  screen moves: it slides 24 px on X from the side of the tab you picked on
  phones and 16 px on Y on the PC rail, while the old one fades out. Settings
  only fades. The header, the tab bar, the rail, the mini-player, toasts and
  the video have their own transition names so they stay on top and live,
  without a ghost of their old position. Each screen keeps its own scroll, so
  the old snapshot is moved by the scroll difference (`--vt-shift`) instead of
  sliding hundreds of pixels. A new switch skips the one running; tapping the
  active mode does nothing. Without the API the new screen fades in; with
  reduced motion it swaps at once.
- The theme curtain now only applies while `data-vt="theme"` is set on
  `<html>`, so mode switches never get it.
- **Rail:** one coral bar that slides to the active mode with the spring, like
  the tab bar pill, instead of a bar per button.
- **Mini-player:** rises 24 px with the spring on `--t-move` and leaves on
  `--t-quick`.
- **Presses:** the buttons that had no press feedback (swipe dots, the
  mini-player title, the resolution menu items, the storage links) scale to
  0.96.
- **Lists:** search results, loading placeholders, library rows, setlist
  tracks and the example searches rise one after another 30 ms apart; only the
  first eight wait.
- **Size:** keyframe consolidation saved 882 B of CSS (659 B net); the View
  Transition rules and `screenSwap.js` still went over, so the budgets went up
  by that much: JS 340,000 → 341,000 B (340,097 B used), CSS 58,000 →
  60,000 B (59,710 B used). Details in `docs/performance.md`.
- Checked in the browser at phone and PC widths: the direction and axis of
  the slide, the header and bars staying above the moving screen, the scroll
  shift, Settings and the back button, the theme curtain, the fallback without
  the API and reduced motion. Still to do on the Pixel: 60 fps during the
  transitions and the Android "Remove animations" setting, plus the `ui.mjs`
  mode-switch timing in the installed app carried over from session 15.

The plan as written:

- Shared motion tokens (durations, easing curves, springs) in the stylesheet,
  used by every animation from here on.
- Transitions between modes, the tab bar and rail indicators, the mini-player
  appearing and disappearing, press feedback on buttons, and list items
  entering.
- The View Transitions API where the WebView supports it, with a plain fade as
  the fallback.
- Checked on the Pixel at 60 frames per second and with reduced motion on.

### 17. Listen: library and queue — done

The library left the Download drawer and is now the Listen screen. What
changed:

- **Tags from the backend.** `/api/library` now returns `title`, `artist` and
  `album`. On disk they come from the same mutagen read that already gave the
  duration, so listing costs no extra file read; on Drive they were already in
  `index.json`. A file without tags falls back to its folder (artist) and its
  name (`Artist - Title`).
- **Four tabs:** Canciones, Artistas, Álbumes and Cola. Search filters songs,
  artists and albums by title, artist and album, ignoring accents and case.
  An artist or album opens a detail with its songs; Escape or "Volver" goes
  back, and every tab and detail keeps its own scroll.
- **Virtual lists** without a dependency: rows are 56 px high, the list scrolls
  with the window like every other screen, and only the visible rows plus a
  margin are mounted. With the 266-track test library the DOM never held more
  than 28 rows. Only the first paint of a list cascades in.
- **Queue in the engine:** `playAt`, `playNext`, `enqueue`, `move`,
  `removeAt`, shuffle (the playing track stays first; turning it off restores
  the order, including tracks added while shuffled) and repeat (off, all, one;
  repeat one only affects auto-advance). Each row has a menu with "Reproducir a
  continuación" and "Añadir a la cola"; the Cola tab reorders by dragging the
  handle (finger or mouse, with auto-scroll at the edges) or with the arrow
  keys on it, and removes with ✕.
- Videos show in Canciones with a tag, open in the video viewer and never enter
  the queue.
- **The drawer is gone**, with its header button, `Library.jsx`, `VideoRow.jsx`
  and the row variant of `Player.jsx`. The mini-player's "Ir a la canción"
  opens Listen and scrolls the virtual list to the row; for a result preview it
  is disabled.
- **Size:** the first script got smaller (233 → 231 KB) because the drawer left
  it; Listen is its own 22 KB lazy chunk. In total the feature costs 9,025 B of
  JavaScript and 955 B of CSS, so the budgets went up to 350,000 B and
  61,000 B. The seven icons Listen uses are inline paths: the Phosphor
  components would have added about 18 KB more.
- Frontend tests: 79 (engine queue, shuffle and repeat; library helpers and the
  virtual list window). Backend: the storage contract checks the tags on both
  adapters.
- Checked in the browser at phone and PC widths with a seeded library. Still to
  do: the Pixel (60 fps scrolling Listen, real touch drag) and the items left
  from session 16. Left for later: Android's back button closing an
  artist/album detail, and focus returning to the row a detail was opened
  from.

The plan as written:

- Browse the library by song, artist and album, with search.
- Long lists are virtualised, so a library of thousands of songs scrolls as
  smoothly as one of ten.
- Queue controls: play next, add to the queue, reorder by dragging, remove;
  shuffle and repeat.

### 18. Listen: now playing — done

Tapping the mini-player's title or artwork opens a full-screen "Ahora suena".
What changed:

- **One movement.** The mini-player and the view share a View Transition name
  (`vt-mini`, with `data-vt="np"`), so the pill grows into the full screen and
  its artwork grows with it; closing runs the same morph backwards. Without the
  API the view slides up and down; with reduced motion it switches at once.
- **Closing:** the chevron, Escape, Android's back button (opening pushes one
  history entry, like Settings) or a swipe down. The swipe follows the finger
  and closes past a quarter of the height or on a fast flick (> 0.6 px/ms),
  otherwise it springs back. Switching mode, opening Settings, opening a video
  or "Ver en Escuchar" close it first without leaving a dead history entry.
- **Artwork and tint.** Library tracks now carry their `.jpg` sidecar as
  artwork. The background is the artwork's average colour (a 24×24 canvas),
  darkened until white text reaches 6:1; without artwork, a hue from the
  artist's name. Track changes crossfade two layers, never `background-color`.
- **Controls:** a draggable seek bar shared with the mini-player (`Scrub.jsx`,
  one implementation), times, shuffle, previous, play/pause, next, repeat, and
  volume from 960 px.
- **The queue is one swipe away:** on phones two pages, "Ahora suena" and
  "Cola", switched with the pills or a horizontal swipe; from 960 px side by
  side. The queue reuses session 17's virtual list, which can now measure
  against its own scroll container.
- **Size:** the view is its own lazy chunk (8.2 KB of JS, 5.1 KB of CSS) that
  preloads when the app is idle; the queue, list and rows moved to a 12.9 KB
  chunk shared with Listen. The first script grew 2.2 KB (history handling,
  the transition helper and the shared seek bar). Budgets went up to
  361,000 B of JavaScript and 66,000 B of CSS.
- Frontend tests: 95 (tint helpers added). Checked in the browser at phone and
  PC widths: morph, back button, focus return, queue page, tint. Still to do on
  the Pixel: 60 fps during the morph and the swipes, real touch. Not tested: a
  video closing the view (the test library has no videos).

The plan as written:

- A full-screen "now playing" view that grows out of the mini-player as one
  continuous animation and shrinks back with a swipe down.
- Artwork-tinted background, seek bar with drag, and the queue one swipe away.

### 19. Listen: playlists — done

Playlists can be created, renamed, deleted and reordered, and songs added from
any song's menu and from "Ahora suena". What changed:

- **Storage, corrected from the plan.** The plan said playlists would use
  conditional writes "like the index", but the cloud index does not: each
  device writes only its own `index-<device>.json` and reading merges them all
  (newest `updated_at` wins per key, deletions are tombstones). Playlists
  follow the same model: `playlists-<device>.json` next to the index files on
  Drive, `.spitifo/playlists.json` (atomic write, hidden from the library) on
  disk. Per playlist the newest edit wins; different playlists never clash. An
  own file that cannot be read is never overwritten. The saved-songs registry
  (ADR 0004) uses the same per-device files: `library-<device>.json` on Drive and
  `.spitifo/library.json` on disk.
- **API:** `GET /api/playlists`, `PUT /api/playlists/{id}` with the whole
  playlist (the client makes the UUID, so creating and editing are the same
  call) and `DELETE /api/playlists/{id}` (tombstone). A save always gets a
  newer `updated_at` than the merged one, even if the clock went back.
- **Listen:** a fifth tab, Listas: create inline, open a playlist to play,
  shuffle, reorder by dragging or with the arrow keys (the queue's drag logic
  is now one shared hook, `useDragSort`), remove songs, rename or delete from
  the header menu. Songs whose files are gone stay in the data but are not
  shown or played.
- **Add from anywhere:** "Añadir a una lista…" in every song's menu and a
  button in "Ahora suena" open the same picker, which can also create a list
  with the song in it.
- **Optimistic:** changes show at once and are saved behind; writes to one
  playlist go out in order. A failed save reverts that playlist and says so.
  Deleting shows "Lista «X» borrada" with Deshacer for 5 s; undo saves it again
  with a newer date, which beats the tombstone.
- **PC rail:** the area under the modes lists the playlists; one click opens it
  in Listen. Phones use the Listas tab and never load the rail list.
- **Size:** the first script grew 0.7 KB; the rest is in Listen's lazy chunks.
  In total +12,971 B of JavaScript and +3,248 B of CSS, so the budgets went up
  to 374,000 B and 70,000 B.
- Tests: 117 frontend (22 for the playlists store), backend model, both
  storage adapters (two devices on the fake Drive) and the API. Checked end to
  end in the browser against the real backend: create, add from the picker,
  the file on disk, the detail and the rail. Still to do on the Pixel: real
  touch drag in a playlist.

The plan as written:

- Create, rename, delete and reorder playlists, and add songs from anywhere.
- Playlists live in the user's storage next to `index.json` (local or Drive),
  with conditional writes like the index, so they sync between devices.
- Optimistic updates: the UI changes at once and the write happens in the
  background, undone with a notice if it fails.

### 20. Speed and size review 1 — done on the PC; Pixel pending

What could be measured and fixed without the Pixel. What changed:

- **The library listing.** `/api/library` on disk re-read every file with
  mutagen and resolved every path on every call. Durations and tags now live
  in `.spitifo/media-cache.json`, keyed by path, size and mtime, and the folder
  is walked with `os.scandir`, resolving only real symlinks. With 300 tracks on
  the PC: 342 → 36 ms per call (median of 5 launches); the first listing after
  a restart that has to build the cache took 258 ms against 2.4 s.
- **The last library is shown at once.** The app keeps the last answer of
  `/api/library` on the device and Listen paints it while the real one loads,
  which hides Drive's seconds-long listing.
- **Icons.** All 51 Phosphor icons became inline SVG paths with only the weight
  each place uses (copied from the package and compared against the
  components), split so the first script carries only the shell's. The package
  is gone. All JavaScript: 373,651 → 288,038 B (−85.6 KB, −17 KB gzip); first
  script 234 → 191 KB. The JavaScript budget went down to 295,000 B.
- **The Windows sidecar** leaves out pygments, sqlite3, watchfiles, yaml,
  websockets, httptools and dotenv, which nothing in the app imports (uvicorn
  falls back to h11). A local build went from 37.8 to 32.7 MB installed; it
  started, listed the library, served ranges, imported cookies, saved a
  playlist and searched YouTube through yt-dlp. The APK needed no change: it
  only installs what it uses.
- Still to do: the Pixel (start-up, library open and scroll, 60 fps in Listen,
  "Ahora suena" and drags), the installed app's mode-switch timing, and the
  installer's size from the release build.

The plan as written:

- Measure every budget again and fix whatever regressed since session 12.
- Start-up: whatever session 12 found slowest, such as lazy Python imports or a
  cached first library page shown while the real one loads. Session 12 found
  it: the uncached library listing (see performance.md).
- Size: unused dependencies, fonts and icons; the Python packages that the
  PyInstaller build and the APK carry but never import.

### 21. Discover: research (no code) — done, ADR proposed

[ADR 0003](adr/0003-discover-data.md), pending review. In short: the genre map
is built at build time from CC0 data only (MusicBrainz genre names, Wikidata,
Discogs dumps) because Every Noise at Once publishes no licence and Spotify
closed its related-artists and audio-features APIs to new apps; the user's
artists get their genres from MusicBrainz and their similarity from the
device plus ListenBrainz, cached in the user's storage; listening is recorded
with Last.fm's play rule in per-device files and never leaves the user's
storage by default; a 3,000-genre map is about 100 KB gzipped and ships with
the app.

The plan as written:

- Where genre tags and artist similarity come from, what each source costs and
  whether it works offline.
- What to record about listening (plays, skips, likes) and where it lives.
- How much data the genre map needs on the device, against the size budgets.
- Deliverable: an ADR with the data sources and the recommendation approach.

### 22. Discover: the genre map — done

Discover now opens on a genre map. What changed:

- **Data, from CC0 sources only** (ADR 0003): `scripts/discover/build_genre_map.py`
  (stdlib only) takes the MusicBrainz genre list and the Wikidata relations
  between the items that carry a MusicBrainz genre id, and adds Wikidata items
  without an id as hidden layout nodes so sibling genres pull together. 2,216
  genres, 4,525 edges; `frontend/public/genre-map.json` is 189,468 B (89,431 B
  gzipped) and rebuilds in about a minute from its cache.
- **Layout:** groups first, then genres. Louvain finds up to 16 groups on the
  graph alone (links through hub genres discounted), a small force layout
  places the groups, and Fruchterman–Reingold places the genres with a pull
  to their group's centre. Without that pull the hubs blurred the middle into
  one soup (reggaeton sat next to dark ambient). Measured by the script:
  related genres at 0.107 of the distance of a random pair (0.144 before) and
  47.7 % of a genre's 10 nearest in its own group (39.6 % before); only 30
  genres have no relation (83 before). The odd neighbours left (bebop near
  punk) come from Wikidata's relations, not from the layout.
- **Discogs' dumps are CC0** at the source (data.discogs.com), which ADR 0003
  had only second-hand; they can feed co-occurrence edges later.
- **MusicBrainz coverage of Spanish and Latin artists:** 20 of 20 found, 18
  with at least one genre (Vetusta Morla and Quevedo have none).
- **The map:** one canvas scaled by `devicePixelRatio` (capped at 2), dots
  batched per group colour, at most about 200 labels per frame by importance
  with a collision grid, pan, wheel and pinch zoom, buttons and keys, a grid
  for hit-testing. Selecting a genre draws its relations and opens a card
  with related genres (which fly there), **"Escuchar muestra"** and "Buscar
  en Descargar". An accent-insensitive search flies to a genre. A frame draws
  in 1.7 ms (2,000 genres) to 2.8 ms (6,000) in the browser.
- **The sample** comes from the iTunes search Download already uses: up to 10
  previews of 30 s, one per artist first, played as a queue in the usual
  player (previews never count as listens). It is a text search, so an odd
  genre name brings songs titled like it.
- On the phone the card is a bottom sheet whose actions stay pinned while the
  related genres scroll. Checked on phone and desktop size, light and dark;
  reduced motion turns flights into jumps and switches inertia off.
- "Tus géneros" (a highlight ring) is wired but empty until session 23, which
  brings the genres of the user's artists.
- Size: Discover is its own lazy chunk; +21,321 B of JavaScript and +6,534 B
  of CSS over `main` (see `docs/performance.md`).
- Not checked yet: the Pixel.

The plan as written:

- An interactive genre map in the spirit of
  [Every Noise at Once](https://everynoise.com/engenremap.html), with more to
  do on it than browsing: zoom, the user's own genres highlighted, play a
  sample, jump to Download.
- Drawn on a canvas so thousands of genres pan and zoom at 60 frames per
  second.

### 23. Discover: recommendations — done

Discover keeps the genre map as its screen and adds a "Para ti" layer on it
(design B, chosen over a feed-first design A): a bottom sheet on the phone, a
360 px panel on the PC. What changed:

- **What the device knows about each artist:** `backend/app/artistinfo.py`
  looks every library artist up in MusicBrainz (genres with votes) and
  ListenBrainz Labs (similar artists), at 1 request per second with a
  descriptive User-Agent, in a background thread. Only artist names are sent;
  the listening history never leaves the device. Results are kept per device
  in `artistinfo-<device>.json` next to the other per-device files (newest
  lookup wins in the merge) and refreshed after 30 days, errors after a day.
- **Matching is strict:** a MusicBrainz candidate is accepted only when its
  name (or an alias) equals the artist's, ignoring accents and case. A looser
  first rule matched a talk show in the library to a drum and bass artist and
  made it the user's top genre; records carry the rule's version so the bad
  ones are looked up again. Collaborations ("Bizarrap & Milo j") count for
  each artist; videos and artists whose tracks are all over 20 minutes are
  skipped.
- **Recommendations** (`backend/app/recommend.py`, pure): each library artist
  weighs `log1p(tracks) + listen score`; the user's genres are the weighted
  sum of their artists' genre votes; candidates are similar artists not in the
  library, scored by the weights that point at them, then re-ranked so one
  cluster of seeds cannot fill the list (each extra pick from the same seed
  counts 0.6x). With the owner's library: rock seeds give System of a Down,
  Deftones and Rammstein, and Don Omar, Bizarrap and Los del Río now bring Bad
  Bunny, Daddy Yankee, Lou Bega, Jennifer Lopez and Shakira.
- **"No me interesa"** is stored per device in `discover-<device>.json`
  (newest change per artist wins), with undo.
- **API:** `GET /api/discover` (status of the lookups, genres, artists) answers
  from memory in a few ms and does not restart the lookups for 10 minutes after
  they finish; `POST /api/discover/dismiss`.
- **The panel:** "Artistas" (reason "Porque escuchas X y Y", sample of that
  artist, ⋯ with "Buscar en Descargar" and "No me interesa") and "Géneros"
  (the user's genres with their share, and close genres never heard, each
  with a sample). The user's genres are ringed on the map; selecting an
  artist rings its genres and flies there, hovering previews them. The camera
  treats the panel as an obstacle, so fitting and flying centre on the part
  of the map that is visible.
- **Fingers and mouse, not only buttons** (the owner's request): the sheet
  drags to three heights with a fling, the PC panel collapses by dragging its
  edge, and a row swiped left is dismissed (with undo); all with Pointer
  Events, so touch and mouse share one path. The gesture maths is pure and
  tested (`frontend/src/discover/gestures.js`).
- Settings gains "Acerca de los datos" crediting MusicBrainz, Wikidata and
  ListenBrainz.
- Size: see `docs/performance.md`; the Discover chunk more than doubled.
- Checked in the browser with the owner's library on Drive, desktop and phone
  size (mouse drags). Not checked: real touch on a phone, the Pixel.

### 24. Speed and size review 2 — done on the PC; Pixel pending

Measured on the installed app with a rewritten `scripts/perf/ui.mjs` (today's
three modes, the library page, the map and "Para ti"), then fixed what missed.
Numbers in `docs/performance.md`; what changed:

- **First visit to Descubrir: 128–142 → 44–57 ms** (target 100 ms). "Para ti"
  is its own chunk with a static frame shown until it arrives, so the first
  visit downloads 32 KB of script instead of 48; the map's data file is
  requested in the same tap that opens Descubrir, in parallel with the chunk
  instead of after it.
- **Start-up with Drive: 5.3 → 1.7–1.8 s.** The small library files keep a
  local copy keyed by Drive's version, so a launch lists the folder once and
  downloads only what changed, four at a time; `/api/library` 3.4 → 0.5 s.
  `/api/discover` answers with what it has and refreshes in the background.
- **Start-up with a yt-dlp update: about 1 s less.** The downloaded yt-dlp was
  imported from its zip before the server was ready, to check that it worked;
  the check now runs in a thread once the server is up. Local library of 300
  tracks: usable in 1.15–1.3 s (v0.3.0: 3.2 s).
- Size: the JavaScript limit went up 4 KB for the split (369,716 B), the CSS
  limit down 1 KB; the installer is 19.95 MB.
- `ui.mjs` skips the scroll test on a library shorter than a screen, and can
  run against the checkout in a headless Chromium.
- Not done: the Pixel.
- Done after the session, for 0.6.1: the first `/api/discover` lists Drive in
  parallel (1.17–1.32 → 0.42–0.63 s), and the yt-dlp update is imported from
  a folder extracted from its zip (0.8–0.9 → 0.43–0.47 s per launch).

The plan as written:

- The same review as session 20, now covering Discover: the map's data and
  rendering, and anything the recommendations added to start-up.

### 25. Redesign «Combinación» — PRs 1–8 done

A chain of pull requests, each reviewed and merged into `main` in order, replaced
the interface with the approved «Combinación» design: the Disco logo, Unbounded
and Onest, one palette in two themes, four tabs and one app for the phone and the
desktop. No feature was dropped and `main` worked at every merge. Plan, design
and per-PR numbers live with the PRs; the sizes are in `docs/performance.md`.

1. **Base.** Tokens for both themes, fonts, logo and favicon, radii, shadows and
   motion curves, and the primitives (buttons, chips, pills, generated covers).
2. **Shell.** Inicio, Buscar, Tu biblioteca and Descubrir; on a phone a tab bar
   and a floating mini player, on a desktop a left navigation, a top bar and a
   floating player bar. The theme moved into Ajustes.
3. **Buscar.** One field: the library as you type, the sources on Enter; result
   rows and a table, verdict pills, the download ring and the result ficha.
4. **Inicio and Tu biblioteca.** The Mezcla record with endless mixes, shelves,
   «Todas tus canciones» and grouped library search.
5. **Pages.** Album, artist and list pages, the track and list menus, the
   playlist picker and the toasts, with their loading, empty and error states.
6. **Ahora suena.** A full screen on a phone and a column beside the pages on a
   desktop, with Cola and Ficha; the docked pane is off on Descubrir.
7. **Descubrir and Ajustes.** The map card with genre-coloured labels, the genre
   card, «Para ti» (a sheet on a phone, a panel inside the map card on a
   desktop), and Ajustes as one page of sections. «Buscar para descargar» is the
   wording wherever Descubrir points to a download.
8. **Veredicto por archivo.** Each download stores its verdict and where the
   metadata and the audio came from (`fileinfo-<device>-YYYY-MM.json`, on disk
   and on Drive), and audio downloads with an iTunes ficha get a 200 px and a
   ~100 px cover next to the file (one batched index write on Drive). With that
   data: pills in the library rows and a «Verificación» column in the desktop
   tables, «Todo coincide» / «3 de 5 coinciden» on an album, «todas
   comprobadas», the Ficha del archivo (Ahora suena, the track menu), a verdict
   chip in Ahora suena and the player bar, and «En el mapa de géneros» with the
   artist's real genres (`GET /api/artist/genres`).

- **Truthful by construction.** A verdict, a provenance or a cover appears only
  from a real record. The verdict only exists at download time, so there is no
  backfill: a file downloaded before PR 8 has no record, shows no pill on a row
  and says «Sin verificar» only in its Ficha, the Ahora suena chip and the
  player bar. A Buscar result keeps full / preview / none until a verification
  or a download says otherwise, and «todas comprobadas» is computed, never
  written. The artist genres card hides when the profiler has no data or the map
  does not know the genre; the album year and genre line stays out (the
  library has neither per album).
- **Size.** The JavaScript limit went from 371,000 B to 393,400 B over PRs 2–8
  and the CSS limit from 103,000 B to 104,600 B. PR 8 ends at 392,865 B and
  104,067 B: it is the one PR that adds five features' worth of code instead of
  replacing it (`docs/performance.md`).
- **Not done.** Installed-app and Pixel runs of `scripts/perf/ui.mjs` for the
  redesign (and the Gallery question for covers beside the audio in
  `Music/Spitifo`), a real Drive account run of the batched index write, a
  «Buscar portadas» tool for the covers of existing files, the app icons with
  the Disco mark (installer and launcher), and the logo decision in
  `PRODUCT.md`.

### 26. Full albums — done (#44, #45, #46)

A user study found that songs could only be fetched one at a time and that an
album never showed in its real order. The approved design: an «Álbumes» shelf
above the songs in Música results; an album sheet with the real tracklist that
says, before anything downloads, which tracks have a full version; a download
queue that runs two at a time; and the album page in Escuchar in disc order, with
the tracks you do not have greyed out.

1. **Backend (#44).** `GET /api/albums/search` (iTunes `entity=album`),
   `GET /api/album/{id}` (iTunes `lookup`, the tracklist in disc order, no
   YouTube yet) and `GET /api/album/{id}/match`. The match makes one YouTube
   search for the whole album and then one per track still without a video,
   three at a time, using the same rules as single songs. It is cached in memory
   for 30 minutes. Every iTunes track keeps its collection id and its track and
   disc numbers, and they are written to the file tags. The local library and
   the Drive index then expose `track_no`, `disc_no` and `album_id`. The Drive
   index version is unchanged, so old indexes keep loading. The local media
   cache moves to version 2, so the first listing after the update reads every
   file once.
2. **Descargar (#45).** In Música mode an «Álbumes» shelf sits above the songs, and
   its search runs in parallel so it never delays them. A card opens the album
   sheet: the tracklist appears at once with «Buscando…», then each track says
   «Completa» or «Solo 30 s». The button queues only the full tracks, and a
   note names the ones without a full version. The queue is a small store
   outside React: two downloads at a time, first in first out, no duplicates,
   with «Reintentar» and «Cancelar las que faltan». It calls the same download
   function as the result rows. Each finished track refreshes the library, and
   one toast closes each album. A pill above the mini player shows the progress
   in every mode and opens the Descargas sheet. While the pill shows, toasts
   move above it. Both sheets live in a lazy chunk.
3. **Escuchar (#46).** The album page sorts by disc and track number. When the album
   has an iTunes id, the page asks for the real tracklist once per session, and
   the tracks you do not have show greyed out in their place with «No está en
   tu biblioteca». They do not play and are not counted by «Reproducir». The
   line under the title reads «9 de 10 en tu biblioteca · 39 min · Todo
   coincide». «Descargar» on a missing row opens the album sheet in any tab.
   The sheet now knows what is already in the library: it marks those tracks
   «En tu biblioteca», never queues them again, and its button reads
   «Descargar la que falta».

- **Truthful by construction.** «Completa» means the match found a video that
  passes the version and title rules; the rest say «Solo 30 s» and are not
  queued. Files downloaded before this change have no track number and keep the
  old order.

### 27. Artists and downloads that are not lost — done (#47, #48, #49)

The user study's worst complaints were downloads, not discovery: a three
second network drop showed a false «Falló la descarga» and lost the download
from view, a retry started again from zero, nothing could be cancelled, and
a reload lost the queue. The approved design also adds an artist page in
Buscar with «Descargar discografía» (a checklist with the studio albums
preselected and a live total), and «Más de <artista>» in Escuchar.

1. **Downloads backend (#47).** Every YouTube download goes through one
   server-side queue, two at a time, first in first out, with the job id as
   its id, so the progress route keeps working. The queue is saved to
   `downloads-queue.json` in the data folder. After a restart, what was
   waiting or running starts again. `POST /api/downloads` enqueues a batch,
   `GET /api/downloads` lists the queue so the app can reattach, and there
   are cancel and retry routes. Cancelling stops yt-dlp from its progress
   hook and deletes the partial files. Each track works in a stable
   `partial-<hash>` folder with `continuedl`, so a retry continues instead
   of starting over. A failed download keeps its folder for 24 hours.
2. **Downloads frontend.** The app mirrors `GET /api/downloads` with one
   shared poll, and only one request is in flight at a time. A network error
   never fails a download. The app shows «Sin conexión» and «En pausa · sin
   red», retries after 1, 2, 4, 8 and then every 15 s, and polls again when
   the network or the app comes back. After a reload it reattaches and says
   «Seguimos con N descargas que dejaste en marcha.» Every row can be
   cancelled. The queue code stays out of the boot chunk: at start a tiny
   module asks once whether anything is pending, so the boot script is
   smaller than before the chain (236,576 B).
3. **Artists backend.** Songs and album results carry the iTunes `artistId`.
   `GET /api/artists/search` returns the ranked artists, and
   `GET /api/artist/{id}` returns the discography in four lists, newest first:
   studio `albums`, `live`, `compilations` and `singles`. iTunes does not mark
   compilations, so the title and the copyright line decide («Lo Esencial»,
   «Hits», a copyright listing three or more years). Duplicate editions
   collapse to the one worth downloading: explicit first, then the fewest
   tracks, so «Ride the Lightning» keeps its 9 tracks and not the 63 of the
   deluxe box. Releases by other artists are dropped.
4. **Artists frontend.** In Música mode the artist shows as «Mejor resultado»
   when the query names it, and opens the artist page: the discography in
   Álbumes, En vivo, Recopilatorios and Sencillos, each album saying how much
   of it you have. «Descargar discografía» is a checklist with the studio
   albums ticked and a live total of songs and MB; it matches and enqueues one
   album at a time, skipping what you own. «Más de <artista>» in Escuchar opens
   the same page. The page and the sheet are a lazy chunk, so the boot script
   grew by 263 bytes (236,839 B).

### 28. «Música» with a way out — done (#53)

Five personas from the user study got stuck in Música mode: the search came
back empty, or with fourteen songs by other artists, and the only thing on
screen was text telling them to change mode by hand. The accent hypothesis was
checked against live iTunes and refuted — Café Tacvba returned 32 results with
accents and 33 without, Rosalía 36 and 36, so the difference was noise. The real
case is that "Rosalía Despechá" is not in the iTunes catalog in either the US or
the ES store, and iTunes answers with unrelated songs instead. The approved
design hands the decision to the user: no automatic YouTube search, explicit
exits they choose themselves.

1. **Backend.** `GET /api/search?mode=matched` now reports `catalog`: `none`
   when iTunes returns nothing, `match` when an item covers every usable word
   of the query (accent- and case-insensitive `fold`, artist + title + album),
   and `weak` when items exist but none covers it. Weak keeps the current
   YouTube matching and still shows the results; it only labels them.
2. **Frontend.** The search state carries `catalog`, and a pure
   `catalogFallback` maps it to an empty or weak plan (old responses and other
   modes keep the old behaviour). With no results, Música shows «No está en el
   catálogo» and three full-width buttons: «Buscar en YouTube», «Buscar en
   todas las fuentes» and «Pegar un enlace de YouTube». The first two switch
   mode and rerun the same query through the existing resync path, exactly
   once; the third clears and focuses the field with a link placeholder until
   the user types. With weak results, or with results where none downloads in
   full (the «Rosalía Despechá» case: the catalog answers with covers and
   karaoke versions that name both words, so `match` is not enough), a compact
   line above the list offers the first two actions as inline buttons. The
   YouTube action is hidden when the server reports YouTube off. The code lives
   in the lazy SearchScreen chunk.
3. **Size.** `dlState` moved out of `searchPlan.js` into its own module, so the
   shell no longer pulls the Search decisions into the boot script: boot JS
   shrank by 1,771 bytes. The new screen costs 1,247 bytes in the lazy
   SearchScreen chunk, and the total JS budget rose from 443,000 to 444,500
   bytes.

Accessibility review and the first-run experience follow as the next PRs of
item 5.

### 29. Accessible search and library — done (#54)

The keyboard and screen-reader pass over Buscar and Escuchar. Ten confirmed
defects from the review, all in the frontend and all without a visual change
except the focus states and the skip link:

1. **Result names.** Result rows no longer override their accessible name with
   «Ver la ficha de X»; the name now comes from the visible title, artist/album,
   verdict, source and duration. Decorative bits stay `aria-hidden`.
2. **Download progress.** The download button keeps a stable name while busy
   («Descargando X»); the percentage lives in a `progressbar` inside it with
   `aria-valuenow`, so polling no longer renames the button or floods the
   screen reader. No live region was added for the percentage.
3. **Results keyboard nav.** ArrowDown/ArrowUp move focus between result rows
   and Home/End jump to the first/last; the list ignores arrows from text
   fields and from controls that already consume them.
4. **Ctrl/Cmd+K.** Alongside `/`, Ctrl+K (Cmd+K on Mac) focuses the search field
   from anywhere, calls `preventDefault`, ignores other text fields, and only
   selects the field's text when it is already focused.
5. **Skip link.** «Saltar al contenido» is the first focusable element, hidden
   until focused, and moves focus to the active screen's main region.
6. **Focus and SR summary.** On desktop (pointer: fine) any completed search
   moves focus to the results heading or empty state, as examples already did,
   including searches typed in the top bar or sent from Discover; touch keeps
   today's behaviour and does not reopen the keyboard. The polite
   summary now includes the downloadable count, e.g. «14 resultados para «q»,
   3 descargables».
7. **Setlist status.** Loading, result count and errors from the setlist expand
   are announced through a polite `role="status"` region.
8. **IME.** Enter during Japanese/Chinese composition (including keyCode 229)
   no longer submits the search.
9. **Virtual library list.** Rows support ArrowDown/Up, PageDown/Up, Home and
   End. A row already rendered takes focus directly; one outside the window is
   reached with an instant `scrollToIndex` (a smooth scroll unmounted the
   focused row before the target arrived, and focus fell to the body) and
   focused once rendered. The list already exposed `role="list"`, `listitem`,
   `aria-setsize` and `aria-posinset`; no per-frame render work was added.
10. **Sheet scrim.** The click-only scrim is `aria-hidden` (the dialog keeps its
    close button and Escape) and stays out of the tab order.

Pure helpers (keyboard target, hotkey and IME guards, the SR summary) have
focused Vitest tests, and the keyboard flows were checked with real key events
in headless Chrome against the dev library (52 songs): skip link, Ctrl+K,
arrows, PageUp, Home and End in the library, arrows and End in the results,
focus after a top-bar search.

The accessibility tree was then read on a Pixel 9 Pro (Chrome over `adb reverse`,
`uiautomator dump`), which is what TalkBack announces. It confirmed the result
names, the radio-button modes and the skip link first, and it found two defects
fixed afterwards: the source badge was read letter by letter («iT»), and title,
artist, verdict and duration ran together without a pause. Rows now read, for
example, «Persiana Americana, Soda Stereo, Me Verás Volver (Hits & Más), 1986.
Sin verificar, ficha de iTunes, archivo de YouTube, 4:52». TalkBack itself
ignores gestures and key events injected through adb, so walking the focus
order by hand on the device, and an NVDA pass on Windows, are still pending.

The fixes cost 1,965 bytes of JS: 586 in the boot script (the Ctrl+K handler
and the skip-link target), 566 in a new `keyNav` chunk shared by the results
and the library, and the rest in the lazy chunks that use it. The JS budget
rose from 444,500 to 446,800 bytes.

### 30. First run — done (#55)

Three personas from the user study opened the app for the first time with no
idea what the search modes were or where the music was saved. There was no
onboarding: the empty library only said «Todavía no has descargado nada.» with
«Ir a Buscar», Google Drive said «No disponible en esta versión» with no way
forward, and the YouTube bot wall asked for a `cookies.txt` in expert language.
The approved design answers those questions at the moment they come up.

1. **Inicio card.** A labelled region at the top of Inicio, under the header, shows «Así
   funciona Spitifo», a real ordered list of three steps (Buscar, descargar,
   escuchar sin conexión) and a footer with «Puedes volver a verlo en Ajustes»
   and «Entendido». It is shown only while the library is empty and the card
   has not been dismissed; Entendido persists `dismissed` in localStorage and
   hides it for good. Step three names the real storage location and falls back
   to «la carpeta que ves en Ajustes» while it is not known yet.
2. **Ajustes entry.** A «Ver cómo funciona Spitifo» row under Guía clears the
   flag to `show` and returns to Inicio with `nav.goTab("home")`. `show` makes
   the card appear even with a non-empty library, `dismissed` keeps it away and
   an absent flag means "only while empty". The three-way decision is a pure
   `shouldShowFirstRun(count, value)` with Vitest tests.
3. **Empty library.** The empty state adds a muted line saying where downloads
   are saved, reusing the same location and fallback.
4. **Drive.** The dead-end subtitle became «Esta versión guarda la música en
   este dispositivo. Google Drive se podrá conectar en una próxima versión.»
   The control keeps its disabled/unconfigured state.
5. **Cookies.** The bot wall leads with plain language (wait and retry, or
   search Todas las fuentes); the original cookies.txt, private window and
   secondary-account instructions keep their wording but move behind «Ayuda
   avanzada». The import button is untouched.

The card was checked live in headless Chrome with an empty library
(`SPITIFO_LIBRARY` pointed at an empty folder), at phone and desktop width:
the card shows, «Entendido» hides it across reloads, and the Ajustes row brings
it back on Inicio. That check caught two layout bugs, fixed here: each step's
text fell into the 26 px number column and wrapped word by word, and a long
storage path overflowed the card and the empty-state line (both now wrap
anywhere). The cookies note also says «Si YouTube frena…» instead of stating
that it is blocking, since Ajustes shows it at all times.

The card is a lazy chunk requested only when the conditions hold, so the boot
script grew by 73 bytes (235,658 -> 235,731 B). The JS bundle grew by 2,925
bytes to 449,149 B, most of it the new Spanish copy (676 B) and the two lazy
chunks; CSS grew by 1,383 bytes to 122,463 B. The budgets rose from 446,800 to
449,700 bytes (JS) and from 122,450 to 123,000 bytes (CSS).

## Dependencies

```
1 Feasibility ──┬── 3 Embeddable backend ──┬── 4 Desktop
                │                          └── 5 Android
2 Exploration ──┴─────────── 6 Storage port ── 7 First connector ──┬── 8 Others
                                                                    └── 19 Playlists
12 Baseline ── 13 Split frontend ── 14 Playback engine ── 15 App shell ── 16 Motion ──┬── 17 Library and queue ── 18 Now playing ── 19 Playlists ── 20 Review 1
                                                                                      └── 21 Discover research ── 22 Genre map ── 23 Recommendations ── 24 Review 2 ── 25 Redesign
                                                             9 Release ── 10 Hardening ── 11 Smaller, signed binaries
```

Session 2 does not depend on session 1 and can run in parallel. It comes early
because it decides how the library is stored, which session 3 needs.

## Risks

- **YouTube breaks yt-dlp.** Without in-app updates, every break needs a release.
- **YouTube's bot check.** On 2026-10-16 YouTube answered "Sign in to confirm
  you're not a bot" to every download from the development PC, hours after the
  same downloads worked. yt-dlp's answer is passing the user's browser cookies
  (`--cookies-from-browser`); the apps may need a way to supply them.
- **APK size.** 56.9 MB before session 11; 29.5 MB with the audio-only ffmpeg.
- **Installer size.** 67 MiB before session 11 (150 MB of the 192 MB installed
  were ffmpeg's video codecs); 22 MiB with the audio-only ffmpeg. The cost is
  compiling and maintaining that build: the pinned versions in
  `scripts/ffmpeg/build.sh` need a bump when ffmpeg ships a security fix.
- **Unsigned binaries.** SmartScreen warns on an unsigned installer until it
  builds reputation. SignPath Foundation declined the project for lack of
  visibility; revisit once it has some adoption.

## Branching

Solo developer, so no long-lived `develop` branch: `main` always works and every
session happens on a short-lived branch.

| Session | Branch | Merge |
| --- | --- | --- |
| 1 Feasibility | `spike/android-chaquopy` | **Never merged.** Only its written decision lands in `main`; the code is rebuilt properly in session 5 |
| 2 Exploration | `docs/storage-exploration` | Merged when the ADR is done |
| 3–8, 10–25 | `feat/<topic>` (e.g. `feat/embeddable-backend`, `feat/desktop-tauri`, `feat/storage-port`, `feat/connector-google`) | Merged when the session's goal works and the tests pass |
| 9 Release | `ci/release` | Merged; releases are tags on `main` (`v0.1.0`, …) |

Rules:

- One branch per session. If a session grows past a reviewable size, split it
  into chained branches instead of one long-lived branch.
- Rebase or merge `main` into a branch before merging it back, so `main` never
  receives an untested combination.
- Small fixes unrelated to the roadmap can still go straight to `main`.
