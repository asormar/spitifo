# Speed and size

Spitifo treats speed, motion and size as features (see the roadmap, "Speed,
motion and size are features"). This page holds the budgets every session is
checked against, the baseline they were set from, and how to repeat each
measurement. The size budgets are enforced in CI; the speed budgets are checked
by hand in the speed and size reviews (sessions 20 and 24, and every few
feature sessions after that).

Baseline: **v0.3.0** (2026-10-19), the published release builds, measured on
2026-10-19 on the two reference devices below. `main` at the time differed from
v0.3.0 only in documentation. The page timings on the Pixel come from v0.3.0
built with `-Pspitifo.inspectable=true` (the same code, with only the WebView
open to DevTools); everything else comes from the published files.

| Device | Hardware | OS |
| --- | --- | --- |
| PC | AMD Ryzen 5 5600H (6 cores), 15.4 GB RAM, NVMe SSD, 60 Hz screen | Windows 10 Pro 22H2, WebView2 |
| Pixel | Pixel 9 Pro (Tensor G4), 120 Hz screen | Android 16, Android System WebView 155 |

## Budgets

| Budget | Target | Limit | PC (v0.3.0) | Pixel (v0.3.0) | PC (session 24) | Checked by |
| --- | --- | --- | --- | --- | --- | --- |
| Launch to usable, local library of 300 tracks | 2 s | PC 3.5 s, Pixel 6 s | 3.2 s | 5.4 s | 1.15–1.3 s ✅ | `ui.mjs`, by hand |
| Launch to usable, the user's own setup (Drive, 13 tracks) | 2 s | — (network-bound, for reference) | 5.5 s | 3.7 s | 1.7–1.8 s ✅ | `ui.mjs`, by hand |
| View switch: tap to the first frame of the new view | 100 ms | 100 ms | mode 13 ms ✅, library 400 ms ❌ | mode 19 ms ✅, library 260 ms ❌ | mode 16–19 ms ✅, content 34–37 ms | `ui.mjs`, by hand |
| First visit to Descubrir: tap to its first content (the map's first frame until 0.15, the genre tiles since T118) | 100 ms | 100 ms | — | — | 44–57 ms ✅ | `ui.mjs`, by hand |
| Tap feedback: tap to the first frame that shows it | 50 ms | 50 ms | 16 ms ✅ | 18 ms ✅ | 16 ms ✅ | `ui.mjs`, by hand |
| Library scroll, 300 tracks | every refresh (60 Hz PC, 120 Hz Pixel) | 60 fps, under 5% dropped frames | 25–32 fps ❌ | 43–50 fps ❌ | 60 fps, 0% ✅ | `ui.mjs`, by hand |
| Frames while the library drawer animates, 300 tracks | no frame over 2 refreshes | same | longest 50–67 ms ❌ | longest 125–150 ms ❌ | no drawer since session 17 | `ui.mjs`, by hand |
| Frames while the map pans and zooms | no frame over 2 refreshes | same | — | — | 60 fps, longest 17–33 ms ✅ | `ui.mjs`, by hand |
| JavaScript bundle (raw, all `.js`) | — | 699,000 B | 314,126 B (gzip 88,464 B) | same file | 369,716 B | CI, `test.yml` |
| CSS bundle (raw, all `.css`) | — | 227,500 B | 52,787 B (gzip 11,115 B) | same file | 102,395 B | CI, `test.yml` |
| Entry chunk JS (what `index.html` loads: its script and modulepreloads) | — | 191,000 B | — | — | 189,926 B (gzip 67,683 B, R65) | CI, `test.yml` |
| Entry chunk CSS (the stylesheets `index.html` links) | — | 61,000 B | — | — | 59,854 B (gzip 13,157 B, R65) | CI, `test.yml` |
| Windows installer | — | 24,000,000 B | 22,707,225 B | — | 19,952,579 B (local build) | CI, `release.yml` |
| Android APK | — | 31,500,000 B | — | 29,451,010 B | — | CI, `release.yml` |

- **Target** is where the app should be; **limit** is the line no change may
  cross. A row over its limit today (❌) is a known debt with a session that
  owns it (below), not a licence to get worse: until it is fixed, a change must
  not make it slower than the baseline.
- The size limits are the v0.3.0 sizes plus about 5–10%, so a feature has room
  but the room is visible. Raising one is a deliberate change to
  `scripts/perf/budgets.json`, reviewed in its own pull request with the reason
  in the description.
- **2026-11-25 (phase 17, library pages and playlists at scale)**: JS
  420,750 → 451,107 B and CSS 131,000 → 139,496 B. The limits grow by exactly
  the measured bundle growth of this phase against `origin/feat/ds-icons`
  (JS 408,517 → 438,874 B, +30,357; CSS 128,554 → 137,050 B, +8,496). The new
  bytes are the playlist tools chunk (search, filters, sorting, folders,
  import, duplicate warning), its CSS and the extra Phosphor paths; no budget
  headroom was added beyond the measured change.
- **2026-11-20**: JS 345,000 → 360,000 B and CSS 123,500 → 128,000 B, before
  the library redesign (saved songs without a file, custom pictures). After
  #69–#71 the bundle sat at 344,700 B of JS and 123,400 B of CSS, with no room
  for the new screens. The limits above are the ones CI enforces.
- **2026-11-25 (fase 16, Buscar)**: JS 420,750 → 433,924 B and CSS 131,000 →
  135,571 B, exactly the measured growth of the search experience (combobox and
  its suggestions, recent searches, type/source chips, legend, progress and
  notices). Measured on the merged `feat/search-ux` tree: JS 408,858 → 422,032 B
  and CSS 128,554 → 133,125 B (final JS 422,018 B). Nothing else was relaxed.
- **2026-11-20**: JS 360,000 → 372,000 B and CSS 128,000 → 131,000 B, before
  the last three library redesign PRs (save buttons in Buscar and Ahora suena,
  custom pictures, Descubrir from saved songs). After #72–#75 the bundle sat at
  354,600 B of JS and 123,500 B of CSS.
- **2026-11-20**: JS 372,000 → 380,000 B for the last library redesign PR
  (Descubrir from saved songs, offline-aware rows). With #77 and #80 merged the
  bundle sat at 371,534 B, and that PR brings it to 372,674 B. The rest is room
  for fixes after the first tests on the phone.
- **2026-11-21**: JS 380,000 → 392,000 B for the «Tocar es escuchar» chain
  (tapping a row plays it, download moves to the ⋯ menu), five PRs over Buscar,
  album and artist pages, the mini-player and Ahora suena. Main sits at
  372,680 B and PR 1 (#84) brings it to 379,447 B, leaving 553 B for the other
  four. Each PR still gets a size review that removes what it duplicates.
- **2026-11-22**: JS 392,000 → 396,000 B for two follow-ups of that chain:
  Populares (top songs) on every artist page, and a tested state machine for
  the history of «Ahora suena» on the phone, which fixes a dead history entry
  after «Ir al álbum» from its menu. With both, the bundle sits at about
  393,000 B after their size reviews; the entry chunk grows about 1.1 kB for
  the navigation controller.
- **2026-11-23**: JS 396,000 → 400,000 B for «Buscar por oleadas» (results
  stream in and each row gets its full version progressively) and the
  per-artist links of «Ahora suena» (#96). Main sits at 393,687 B; the search
  waves add 2,289 B (stream reader, lazy-row queue, the «Buscando» state and
  tap priority, reusing the album match stream client) and #96 adds 501 B.
  With both, the bundle sits at about 396,480 B.
- **2026-11-24**: fresh baseline, `main` at `215f5de` (PR #100 merged): JS
  398,405 B across 40 files (entry chunk `index-*.js` 141,238 B) and CSS
  128,002 B across 19 files (entry chunk `index-*.css` 38,684 B). Both budgets
  were effectively saturated (1.6 KiB and 2.9 KiB of headroom). The owner
  approved bigger budgets ahead of the coming icons, lyrics, sharing and
  playlist work: **JS 400,000 → 460,000 B and CSS 131,000 → 150,000 B**, the
  fresh baseline plus about 15% headroom, rounded up to the nearest 10,000 B.
  **Policy going forward**: this is a one-time, deliberate headroom raise for
  known upcoming work, not a new default margin. Each later PR still raises a
  budget only by its own measured growth (built before and after, the
  difference rounded up, same as every entry above) and says why in the pull
  request — it does not dip back into this 2026-11-24 headroom just because
  it is there. The installer and APK budgets are unchanged: building either
  needs the full Tauri/Rust or Gradle/Chaquopy toolchain, which this baseline
  session did not set up, so there is nothing fresh to measure them against.
- **2026-11-26**: JS 460,000 → 470,000 B while merging the Spotify-gap chain.
  Phase 14 (#118, addressable pages, a stack per tab, the guide and settings
  buttons on every tab) measured 452,500 B on `main` before it and 460,900 B
  after it (+8,400 B), which went 900 B over the old budget; the raise is that
  growth rounded up to the nearest 10,000 B.
- **2026-11-26**: JS 470,000 → 501,000 B and CSS 150,000 → 159,000 B for
  phase 17 (#119, playlists at scale: folders, CSV import, bulk edit, sort and
  filter, cover and description sheets, duplicate warning). Built on `main`
  after #118 and on the merged branch: JS 460,922 → 491,145 B (+30,223 B) and
  CSS about 142,440 → 150,975 B (+8,535 B), each rounded up to the next
  1,000 B.
- **2026-11-26**: JS 501,000 → 510,000 B for phase 18-19 (#120, native
  motion: predictive back, draggable sheets, haptics and the finger-following
  tab swipe). Built on `main` after #127 and on the merged branch: about
  496,740 → 505,511 B (+8,771 B), rounded up to the next 1,000 B.
- **2026-11-26**: JS 510,000 → 524,000 B and CSS 159,000 → 166,000 B for
  phase 20 (#121, the desktop: collapsible and resizable rail, both dividers,
  the `?` shortcut sheet, in-app shortcuts, the multi-selection bar, drop
  targets and the optional custom title bar). Built on `main` after #120 and
  on the merged branch: JS 505,511 → 519,204 B (+13,693 B) and CSS
  154,703 → 161,302 B (+6,599 B), each rounded up to the next 1,000 B.
- **2026-11-26**: JS 524,000 → 536,000 B and CSS 166,000 → 171,000 B for
  phase 22 (#122: synced lyrics, sharing, streaming quality and large text).
  The page-URL share helper from #118 (`app/share.js`) is dropped in favour
  of #122's `shared/share.js`, as decided for that phase. Built on `main`
  after #121 and on the merged branch: JS 519,204 → 531,142 B (+11,938 B) and
  CSS 161,302 → 167,041 B (+5,739 B), each rounded up to the next 1,000 B.
- **2026-11-28**: CSS 171,000 → 189,000 B for phase 21b (design tokens:
  every spacing, type size, radius, duration, curve and colour in component
  CSS now comes from `shared/tokens.css`, and `shared/designLiterals.test.js`
  keeps it at zero). A `var(--sp-3)` is longer than the `12px` it replaces,
  and the zone tokens add their own definitions. Built on `main` (f4b4a46)
  and on the merged branch: CSS 167,041 → 184,962 B (+17,921 B; gzip
  44.5 → 45.3 KiB). The limit is that size plus about 2 %, rounded up to
  the next 1,000 B, so the next small style change does not fail CI. JS does
  not move.
- **2026-11-29**: JS 536,000 → 547,000 B for the fixes that came out of the
  phase 23 verification (#131-#140 and the T55 tasks: queue, navigation,
  gapless, lyrics, download failures, search box, notices). Measured on this
  branch (main 00e5b56 plus the direct-download failure fix): 535,556 B. The
  limit is that size plus about 2 %, rounded up to the next 1,000 B, so the
  next small fixes do not fail CI. CSS does not move.
- **2026-11-29**: JS 547,000 → 555,000 B and CSS 189,000 → 193,000 B,
  approved by the owner, for the rest of the phase 23 tasks (T55: the
  reparto estimated about 6.9 KB of JS still to come). Measured on `main`
  (799fe12): JS 546,298 B and CSS 188,929 B, so 0.7 KiB and 0.1 KiB were
  left. Each later task still records its own measured growth here.
  - T54, export a playlist as M3U8 (`listen/playlistExport.js` and the list
    menu item): JS 546,318 → 546,805 B (+487 B). CSS does not move.
  - R19, the chosen format next to «Descargar» in the result menu: JS +169 B
    and CSS +236 B.
  - R25, the library strip's retry cycle and the shared `nudge`: JS 546,974 →
    548,005 B (+1,031 B) and CSS 189,165 → 189,881 B (+716 B).
  - R18, the «Escucha algo ya» sample card on the empty Inicio: JS 548,005 →
    549,826 B (+1,821 B) and CSS 189,881 → 192,232 B (+2,351 B).
  - R14, «Descargar lista» with Internet Archive tracks and an inline error:
    JS 549,826 → 550,862 B (+1,036 B; about 230 B of it is `downloadTrack`
    moving to a shared chunk) and CSS 192,232 → 192,415 B (+183 B).
  - R05, download errors in Spanish shown in the queue row: JS 550,862 →
    551,936 B (+1,074 B) and CSS 192,415 → 193,462 B (+1,047 B).
  - R10, an iTunes failure shown in Buscar and in Populares: JS 551,936 →
    552,539 B (+603 B) and CSS 193,462 → 193,883 B (+421 B).
  - R33, one success notice per download or album: JS 552,539 → 553,076 B
    (+537 B). CSS does not move.
- **2026-11-29**: CSS 193,000 → 197,000 B, approved by the owner, for the
  error states of R05, R10 and R14 (version B of the motion lab: errors shown
  where they happen). With R25 (#178) and R18 (#179) merged about 0.8 KiB
  was left.
- **2026-12-01**: JS 555,000 → 562,000 B and CSS 197,000 → 200,000 B,
  approved by the owner, for the second T55 batch and the review leftovers.
  Measured on `main` (43669a5): JS 553,076 B and CSS 193,883 B. Each change
  below was measured on its own branch from the previous `main` (JS 552,539
  and CSS 193,883 B), so they add up:
  - R36, add-to-list and Drive waits with real playlist mosaics: JS +1,132 B
    and CSS +279 B.
  - R40, the back crumb names its destination: JS +378 B. CSS does not move.
  - R41, artist and album links outside the play button, with a touch zone
    below the title: JS +1,034 B and CSS +1,150 B.
  - R42, a library artist opens its local page; similar artists share a
    genre: JS +1,092 B and CSS +649 B.
  - Player prefetch and clock fixes (review leftovers X01, X02, X06): JS
    +211 B. CSS does not move.
  Together about JS 556,900 B and CSS 195,960 B, which left too little room
  for the approved R43-R54 mock-ups.
  - R54, honest «Coincide», a reversible source filter and no «En vivo»
    chip: JS 555,620 → 555,555 B (-65 B). CSS does not move.
- **2026-12-01**: JS 562,000 → 570,000 B and CSS 200,000 → 204,000 B,
  approved by the owner, for the rest of the approved T55 mock-ups (R43-R53)
  and the review leftovers. With every open pull request of the batch merged
  JS would have reached about 563,800 B. Each change below was measured on its
  own branch, so they add up:
  - R45, «Ahora suena» cards: JS +246 B and CSS +19 B.
  - R44, the library list view (and the grid/list switch fix): JS +805 B and
    CSS +71 B.
  - R47, covers in the rail's lists: JS +965 B and CSS +653 B.
  - R53, the source of a result on the phone: JS +104 B and CSS +541 B.
  - R48, wide screens: JS +95 B and CSS +281 B.
  - Review leftovers X21, X24 and X25: JS +45 B and CSS +595 B.
  - R43, the detail page actions and the header colour from the cover: JS
    about +2,649 B and CSS about +1,400 B.
- **2026-12-03 (R65, entry chunk)**: the totals above say nothing about what
  the first paint waits for, so `check_size.mjs bundle` now also measures the
  entry chunk on its own (the script, `modulepreload` and stylesheet tags of
  `index.html`) against `budgets.json` → `entry`. Measured on `main`
  (e4b8c57): entry JS 196,338 B (gzip 69,375 B) and CSS 61,424 B (gzip
  13,396 B); total JS 566,297 B. After R65: entry JS **189,926 B** (gzip
  67,683 B, −6,412 B) and CSS **59,854 B** (gzip 13,157 B, −1,570 B); total JS
  **564,680 B (−1,617 B)**, total CSS does not move. What moved:
  - `App.jsx` imports `lazy` by name instead of using `React.lazy`: the default
    export of `preact/compat` is an object holding the whole compat API, and
    using it kept all of it in the entry. About −1,950 B of JS, entry and total.
  - The stream error notice, the «Ahora suena» panel divider and the
    multi-selection bar (and their CSS) now come with the video host's chunk
    (`app/ShellExtras.jsx`), which the shell already requests on mount. None
    of them paints in the first frame (the notice exists only after a failure,
    the divider is transparent until hovered, the bar mounts closed and
    hidden). A chunk of their own cost about 200 B each in import headers and
    dependency maps; sharing the existing chunk costs about +330 B in total.
  - Not moved: the `?` shortcut sheet is what keeps `shared/Sheet.jsx` in the
    entry, and 15 lazy chunks import Sheet; splitting it out cost +1.8 KiB of
    total JS for every sheet in the app.
  The limits are the measured entry plus about 0.6 % (JS) and 1.9 % (CSS),
  rounded up to the next 1,000 B, so a small change fits but a whole module
  slipping into the entry (an `import` where an `import()` was meant) fails
  CI. Same policy as the totals: raising either one goes in its own entry here
  with the measured growth.
- **2026-12-09 (entry headroom)**: the entry JS had reached 190,941 B of its
  191,000 B limit (59 B left) on `main` (0a59e2c), with total JS at 567,454 B.
  After: entry JS **175,454 B** (gzip 62,376 B, −15,487 B; 15,546 B under the
  limit) and total JS **568,127 B (+673 B)**. No limit moves. What moved:
  - `listen/rows.jsx` (SongRow and QueueRow, Thead, Bars, linkProps) now
    travels in its own chunk (`listen/rowsChunk.js`), loaded by
    `ListenProvider` with the same ready-slot pattern as `pageLoader.jsx`.
    None of it paints in the shell's first frame: the rows only appear inside
    screens that are already lazy, and `App` requests the chunk at boot on
    Inicio, Buscar and Tu biblioteca (in parallel with the boot screen's own
    chunk) and when the app goes idle everywhere else. Leaving the entry with
    it went `listen/icons.jsx` and `shared/viewIcons.js`, which only `rows.jsx`
    pulled into the entry. The cover initial moved to `shared/ui.jsx` so the
    player bar does not drag the rows chunk back in.
  - Three icon paths with no use anywhere (`ShareNetwork`, `CaretUp` in
    listen, `Gauge` in settings) are gone, the unused default `React` import
    in `LibraryStrip.jsx` is gone (it cost nothing: the bundler already shook
    it), and five paths written twice (`ListPlus`, `Clock`, `UploadSimple`,
    `ArrowSquareOut`, and `CaretRight`, which was already in `BASE`) now live
    once in `shared/viewIcons.js`. That offsets most of the new chunk's import
    headers: the rows chunk alone measured +2,629 B of total JS.
  - Not moved, again: `shared/Sheet.jsx` stays in the entry with the `?`
    shortcut sheet (see R65 above); the split costs more total JS than the
    icons and dead code saved here.
  `entryChunk.test.js` guards the new shape (no static `rows.jsx` import from
  the provider or the shell, the boot and idle preloads, and one home for
  every shared icon path).
- **2026-12-09 (total headroom)**: total JS had reached 568,130 B of its
  570,000 B limit (1,870 B left) on `main` (e74f710), with entry JS at
  175,454 B. After: total JS **565,266 B (−2,864 B)** and entry JS
  **174,063 B (−1,391 B**, gzip 62,551 B). No limit moves and the entry does
  not grow. Three things were written once instead of several times, each
  measured on its own build:
  - The sheet header drawn by hand in five sheets (`listen/ArtSheet.jsx`,
    `listen/PlaylistPicker.jsx` and the three of `listen/PlaylistTools.jsx`:
    pick a list, import and cover) is now `SheetBar` (`shared/Sheet.jsx`),
    which renders the same bar (title and «Cerrar» button). −869 B of total
    JS; the entry does not move, as `SheetBar` was already in it.
  - `JSON_HEADERS` lives once in `shared/api.js`: gone are the five local
    copies (`discover/reco.js`, `listen/art.js`, `listen/playlists.js`,
    `listen/saved.js`, `player/listens.js`) and nine inline
    `{"Content-Type": "application/json"}` literals. `fetch` does not mutate
    the headers object it is handed, and those five modules already reused
    one object across calls. −399 B more of total JS and −135 B of entry.
  - Stretches shared by sibling icon paths are written once, as `REPEAT`
    already was for Repeat/RepeatOnce: in `shared/icons.jsx`, `BOOKS_HEAD`
    and `BOOKS_SEG` (Books and Books:fill), `GEAR_A`, `GEAR_B` and `GEAR_C`
    (GearSix and GearSix:fill), `SPK_HEAD` (SpeakerHigh and SpeakerLow),
    `SPK_TAIL` (SpeakerHigh and SpeakerSlash) and `VINYL_HEAD` (VinylRecord
    and its fill); in `shared/viewIcons.js`, `TRAY` (DownloadSimple and
    UploadSimple), `LIST_HEAD` (Playlist and ListPlus) and `CIRCLE`
    (Prohibit and Clock); in `listen/icons.jsx`, `FOLDER_HEAD` (Folder and
    FolderPlus). −1,596 B more of total JS and −1,256 B of entry.
  Every factored path still matches `@phosphor-icons/core` byte for byte:
  `icons.test.jsx` now resolves the concatenations as well as the plain
  literals, and a render of every icon and weight in every view, captured
  before the change, is identical after it. No text, style or behaviour
  changes; the only other test change is one `Sheet` mock gaining the
  `SheetBar` its sheet now renders.
  Checked and left alone: exports used only by tests (Rollup already shakes
  them out of the bundle, so removing the `export` would save nothing),
  duplicated function bodies (none, exact or renamed) and `manualChunks`
  (already measured worse, see R65).
- **2026-12-11 (T80, one song menu everywhere)**: total JS limit 574,000 →
  **578,000 B**. `main` (04983f0) measured 573,637 B; the branch, rebased on
  it, 576,677 B (+3,040 B, rounded up to the next 1,000 B). The growth is new
  behaviour, not waste: «Añadir a una lista» and «Guardar» on every search
  result, one save path (`saveResults` in `listen/saveSong.js`) shared by the
  heart, the menu and the list picker, «Quitar de esta lista» with undo, and
  the queue notices. Entry JS does not move past its limit (173.3 of
  186.5 KiB) and CSS stays under its own (197.5 of 199.2 KiB).
- **2026-12-11 (T81, fill a list without leaving it)**: total JS limit
  578,000 → **582,000 B**. `main` (b9a3473) measured 576,677 B; the branch
  581,922 B (+5,245 B, almost all of it in the PageHost chunk). New
  behaviour again: the search inside a list (`listen/ListAdd.jsx`, library as
  you type and catalogue on Enter, «Añadir» on every row through the same
  `saveResults`), and «Nueva lista» creating «Mi lista n.º N» and opening it
  with that search. The old naming field in «Ver todo» is gone. Entry JS
  173.7 of 186.5 KiB; CSS 198.4 of 199.2 KiB.
- **2026-12-12 (T87, prepare the streams of visible rows)**: total JS limit
  582,000 → **584,000 B**. `main` (18a0375) measured 581,922 B; the branch
  583,158 B (+1,236 B, after folding shared row pieces into `Grip`,
  `RemoveBtn`, `RowTxt`, `ArtBox` and `RowImg` to offset part of it). New
  behaviour: a row of a list, album or artist page that comes into view
  prepares its stream (one shared IntersectionObserver, at most 2 in flight
  and 60 a minute, nothing on mobile data or Save-Data), so a tap without
  hover plays in ~12 ms instead of ~250 ms. Entry JS 173.8 of 186.5 KiB.
- **2026-12-12 (T85, a new folder lists its songs before their tags)**: total
  JS limit 584,000 → **585,000 B**. `main` (4bbbd40) measured 583,158 B; the
  branch 584,091 B (+933 B): the unread rows, the count strip and the polling
  while a new folder is read. CSS 198.8 of 199.2 KiB.
- **2026-12-12 (T94, the Filtros sheet closes with Escape and back)**: total
  JS limit 585,000 → **586,000 B**. `main` (e3f8cb8) measured 584,912 B
  after the UX/UI critique fixes (T89-T92); the branch 585,010 B (+98 B):
  the «Filtros» sheet moves into the navigation stack, so Escape and the
  Android back button close it like every other sheet.
- **2026-12-14**: JS 586,000 → **596,000 B** and CSS 204,000 → **208,000 B** for
  the thirty UX findings fixed before 0.13.0 (confirm before deleting a file,
  multi-select in Search and on phones, undo and clear for the queue, the guide
  as a sheet, cancellable Internet Archive downloads, narrow-table columns).
  `main` (7507bc6) was left under both limits; the branch measures 595,894 B of
  JS and 207,747 B of CSS, each rounded up to the next 1,000 B. The entry chunk
  keeps its own limits.
- **2026-12-16 (T100, update from inside the app)**: CSS 208,000 → **209,000 B**.
  `main` (ac852dd, with the folded list tools on phones) was under both limits;
  the new-version card (in the ShellExtras chunk, loaded after the first paint,
  with download progress and errors) brings the branch to 208,695 B of CSS,
  rounded up to the next 1,000 B. JS stays at 596,000 B (the branch measures
  about 594,700 B). The entry chunk does not grow.
- **2026-12-16 (0.14.0, the APK)**: APK limit 31,000,000 → **31,500,000 B**.
  The 0.14.0 release build measured 31,012,778 B, 73,219 B more than 0.13.0
  (30,939,559 B): everything merged since (#306-#308), mostly the in-app
  update; the APK carries the whole backend and frontend, so the Windows
  installer code and the new UI count too. The new limit
  leaves about 0.5 MB for the next releases.
- **2026-12-16 (T109, T111, T112)**: JS 596,000 → **602,000 B**. `main`
  (a05aed26) measured about 595,400 B; the branch measures 601,085 B after its
  review fixes (no replay of widget commands, «Ver en el catálogo» waits for the
  lookup, genre aliases), rounded
  up to the next 1,000 B: a library artist opens the full catalog artist page
  with «En tu biblioteca» inside it (+~1.3 KB, with its fallbacks), the Android
  bridge carries like, shuffle, repeat and «Mezclar Me gusta» for the lock
  screen and the home screen widgets (+~2.6 KB), and Descubrir asks the new
  /api/genre-samples endpoint. CSS and the entry chunk keep their limits.
- **2026-12-22 (T115, bring your music from another app)**: JS 602,000 →
  **647,000 B** and CSS 209,000 → **224,000 B**. `main` (9a121eba) measured
  601,144 B of JS and 208,925 B of CSS; the branch measures 646,002 B
  (+44,858 B) and 222,942 B (+14,017 B), each growth rounded up to the next
  1,000 B. Almost all of it is the import screen, a lazy chunk that only loads
  when it is opened: `ImportFlow-*.js` 29.2 KB (screens, texts and its 23
  Phosphor icons) with its CSS 11.0 KB, plus `services.js` 6.0 KB of service
  steps and error texts in the same lazy path. What every visit carries is
  small: the entry chunk grows 1.5 KB (the «¿Vienes de otra app?» card and
  «Completando N de M…» line with their store, 1.7 KB, and one icon, 1.9 KB,
  split out of the lazy set), Ajustes 1.8 KB, rows 0.8 KB (gray «Buscar a
  mano» rows, visible pending rows ask first) and the stream prefetch 0.5 KB
  (queued pending songs ask first). Entry budgets are unchanged (JS 9.0 KiB
  and CSS 1.8 KiB of headroom).
- **2026-12-22 (T115, followed artists in the library)**: JS 647,000 →
  **648,000 B**. The bundle measures 647,654 B (+1,652 B): the followed artists
  in the import store and the library index, «Dejar de seguir» with its undo,
  and one Phosphor icon. CSS and the entry chunk keep their limits (entry JS
  has 6.3 KiB of headroom left).
- **2026-12-22 (T118, Discover and the made-for-you lists)**: JS 654,000 →
  **699,000 B** and CSS 224,000 → **227,500 B**. The bundle measures 697,022 B
  of JS (+44,154 B over 652,868 B) and 226,638 B of CSS. The old "Para ti" panel
  is gone; the new code is six pages (a genre's songs, all genres, the weekly
  list, new releases, one release, "Vuelve a escucharlas"), choosing several
  songs at once and going through previews. It lives in lazy chunks
  (`MadePage-*.js` 25.2 KB, `MapPage-*.js` 15.4 KB, `MadeShelf-*.js` 4.0 KB)
  that load when they are opened. The entry chunk grows 1.1 KB and stays under
  its own limit, so launch does not pay for them.
- **2026-12-22 (T117/T120, 0.16 fixes)**: JS 649,500 → **654,000 B**. The bundle
  measured 652,868 B with the real song and audio data in the "Datos" tab of a
  streamed song (about 3 kB, in the player chunk: nothing at start-up) and the
  hourly update check. The entry JS stays under its own budget.
- **2026-12-22 (T115, review fixes)**: JS 648,000 → **649,500 B**. The bundle
  measures 649,024 B (+1,370 B): the import store follows source work (slow
  polling, backend epoch, reload after a restart), the stream error says
  «no encontrada» or «no se pudo buscar ahora» for an imported song, and the
  mockup's two texts. CSS and the entry chunk keep their limits.
- The speed numbers are medians of several runs (see each section). The PC
  figures were taken with nothing else running: a compile in the background
  made every start-up number about 20% worse.
- **Session 24** measured a local 0.6.1 build of the session's branch, installed
  on the PC, with a downloaded yt-dlp update present (as on any installation
  after its first update). The ranges leave out the first launch of each set,
  which builds the media cache or follows the install's antivirus scan
  (3.1–3.8 s). Same day, same conditions, an empty library: 0.6.0 and 0.6.1
  both reached usable in 1.1–1.25 s, so the start-up gain over 0.6.0 is the
  yt-dlp import and the Drive reads below, not noise. The Pixel was not
  measured again.

## Where the start-up time goes

### PC (Windows, PyInstaller sidecar)

Launch to usable is three sequential steps. Medians of 5–7 runs, warm disk cache:

| Step | Local library, 300 tracks | User's setup (Google Drive, 13 tracks) |
| --- | --- | --- |
| Tauri shell starts and spawns the sidecar; sidecar boots until `SPITIFO_READY` | 2.0 s to the app's navigation (sidecar alone: 1.0 s) | 2.4–2.7 s (sidecar alone: 1.7 s) |
| Page load: HTML, the 307 KiB script, first contentful paint | FCP 0.5 s after navigation (DOM ready at 0.2 s) | FCP 0.5–0.95 s |
| First `GET /api/library` answered | 0.8–1.3 s after navigation | 2.4–2.8 s after navigation |
| **Launch to usable** | **3.1–3.3 s** | **5.5 s** |

What the sidecar spends its 1.0 s on (`python -X importtime`, and timing the
lifespan step by step in the same interpreter):

- **Importing `backend.app.main`: about 1.0 s frozen (1.3 s from the venv).**
  The biggest pieces are `asyncio` with the standard library it pulls in
  (logging, concurrent.futures, ssl, socket: ~0.47 s), Starlette (~0.28 s) and
  httpx, which `ytdlp_update` imports at module level (~0.22 s).
- **yt-dlp is not imported at start-up.** `sources` registers it lazily and
  `runtime.bundled_ytdlp_version()` reads its version without importing it.
  Until session 24 it was imported early when a downloaded yt-dlp zip was newer
  than the bundled one (`runtime._insert_zip` tried the import to fall back if
  it failed), which is every installation after its first yt-dlp update:
  importing from the zip takes about 1.1 s on the PC (zipimport compiles every
  `.py` again on each launch; the same files extracted to a folder import in
  0.7 s once their `.pyc` are written). The zip now goes on `sys.path` without
  being imported, and `runtime.verify_ytdlp_zip` tries the import in a thread
  once the server is up (a zip that fails is dropped as before). With the
  update present, launch to the app's navigation went from 1.55–2.13 s to
  0.85–0.93 s.
- **After session 24: the yt-dlp update is imported from a folder.** Once
  `verify_ytdlp_zip` has imported the zip, it extracts it to
  `yt-dlp-<version>/` next to it and compiles the modules that import loaded
  (69 of the zip's 1,046 `.py`; compiling all of them takes 15 s), and every
  later launch puts that folder on `sys.path` instead of the zip. A marker
  file with the zip's SHA-256 is written last, so a cut extraction is ignored;
  a folder that fails to import is deleted and the next launch goes back to
  the zip. The `.pyc` are written by the extraction because the frozen app may
  not write bytecode. The import, from the venv with `python -B` on the PC,
  5 runs: zip 0.79–0.91 s, folder 0.43–0.47 s. The extraction is a one-off
  1.0–1.7 s in the background, on the launch after each update. Modules
  imported later (YouTube's extractor, at the first search) are not
  precompiled, and still import faster from the folder than from the zip
  (0.82 s against 1.0 s for the whole package without `.pyc`).
- **With Google Drive as the library, building `DriveStorage` in the lifespan
  adds 0.2–0.7 s before `SPITIFO_READY`** (token store, HTTP client, TLS
  context), and the first `/api/library` lists the Drive folder over the
  network (2.4 s for 13 tracks). The second call is served from the cache in
  4 ms.
- **Session 24: Drive's start-up reads.** They were sequential: resolve the
  `Spitifo` folder by name, list the `index-*` files, download each one. Now
  the small library files (`index-*`, `playlists-*`, `listens-*`, …) keep a
  local copy in `<data dir>/snapshots/` (`backend/app/cloud/snapshot.py`),
  keyed by the version Drive reports and checked with SHA-256 on every read,
  so a launch lists the folder once and downloads only what changed, up to
  four files at a time; the folder ids are remembered too. The copy is never a
  source of truth: anything unreadable is fetched again. `/api/library` on the
  owner's Drive: 3.4 s → 0.5 s, launch to usable 5.3 s → 1.7–1.8 s.
- **Session 24: `/api/discover` never waits for a refresh.** Its inputs are
  cached for 30 s; an expired value is now returned at once and refreshed in a
  background thread (stale-while-revalidate), so only the first request after
  a launch waits for Drive: 3.8 s → 1.2–2.2 s on the owner's setup, every
  later one 5–7 ms. It still lists Drive five times in a row (the listens are
  listed twice), which is the next thing to cut there.
- **After session 24: the first `/api/discover` lists Drive in parallel.** Its
  four inputs (library, artist records, dismissals, listens) are loaded at the
  same time, the monthly and aggregate listens files come from one `files.list`
  (`(name contains 'listens-' or name contains 'listenagg-')`, following
  `nextPageToken`, which no listing did before), and a folder id already
  resolved is read without the adapter lock, which `_load_index` holds while it
  lists. The enricher that starts after the request reuses its fresh inputs
  instead of listing them again. On the owner's Drive, installed 0.6.1 with
  only the sidecar swapped, 4 launches each: the cold request 1.17–1.32 s →
  0.42–0.63 s, its listings 4 sequential → 3 parallel, and Drive listings per
  launch (library, Discover, enricher, listen history) 12 → 6.
  `tests/test_discover_drive.py` counts them on the fake Drive. The 4.4 s gap
  once seen before an `alt=media` download did not come back (no downloads in
  8 launches): httpx logs a request when its response headers arrive, so that
  gap was Drive's own time to answer the download, not work in the app.
- **A local `/api/library` is not cached: 300 tracks take 0.7–0.8 s on every
  call** (about 2.5 ms per file, reading each file's duration), and 6 s on the
  first call after the files were written (Windows Defender scans them).
- The very first launch after installing took 1.9 s to `SPITIFO_READY` instead
  of 1.0 s, and 0.8 s for the first `GET /`: the antivirus scans the unpacked
  runtime once.

### Pixel (Android, Chaquopy)

The phone starts the backend much faster than the PC: Chaquopy's interpreter
and the app's bytecode are already unpacked after the first launch, and there
is no antivirus in the way. Medians of 5 cold starts (`am force-stop`, then
`am start`), times from the launch as logged by `ActivityTaskManager`:

| Done at (time since launch) | Local library, 302 tracks | User's setup (Google Drive, 13 tracks) |
| --- | --- | --- |
| First frame of the Activity (the "Starting…" text) | 0.13 s | 0.09 s |
| `Backend.setUp`: frontend check, ffmpeg symlinks and probe, `Python.start` | 0.24 s | 0.22 s |
| `import backend.app.main` (0.17 s of its own) | 0.42 s | 0.39 s |
| Lifespan, `backend ready` | 0.44 s | 0.44 s |
| WebView created, `GET /` answered | 0.53 s | 0.59 s |
| First `GET /api/library` answered | **4.7–4.9 s** | **3.4–3.9 s** |
| **Launch to usable** (`ui.mjs`) | **4.8–5.8 s** | **3.7 s** |

- **Everything before the library takes half a second.** Python, the imports
  and uvicorn are not where the time goes on the phone.
- **The local library is the slowest step: 4.2 s for 302 files**, about 14 ms
  per file, because every request walks the public Music folder through FUSE
  and reads every file's duration, with no cache.
- **With Drive, the library waits for the network** (~2.8 s to list the folder)
  and for Kotlin to hand Python a fresh Google token (`DriveAuth` refreshes it
  silently about 0.6 s after launch).
- Found while measuring: **in one of five launches `/api/library` answered 503**
  because the page asked before that token had arrived (request at 0.8 s, token
  at 1.06 s), and the page did not ask again within the next 10 s, so the
  library stayed unloaded. Fixed: a request that finds no token yet now waits
  up to 5 s for it (`STARTUP_TOKEN_WAIT_S` in `backend/app/cloud/android.py`).

## Cold start with a real library (2026-11-24)

The Pixel's cold-start numbers above (302 and 13 tracks) were the only ones on
record; a seeded library large enough to represent a real collection had never
been measured. Using `backend_start.py` against the checkout's own `.venv`
(not an installed build) with libraries from `seed_library.py --count 2000
--folders 100` and `--count 20000 --folders 500`, removed with `--remove`
right after:

| Tracks | `ready_ms` | `index_ms` | `library1_ms` | `library2_ms` |
| --- | --- | --- | --- | --- |
| 2,000 | 598 ms (median of 5) | 74 ms (median of 5) | 83 ms (median of 5; see below) | 67 ms (median of 5) |
| 20,000 | 662 ms | 89 ms | 791 ms (single run; see below) | 625 ms |

For 2,000 tracks, `backend_start.py`'s own `statistics.median` of 5 runs
already hides the real story: the first of the 5 runs measured `library1_ms`
at **13,429 ms**, and runs 2-5 were 78-92 ms. That gap is not the scan code —
it is Windows Defender scanning the 2,000 files `seed_library.py` had just
written, the same effect already documented above for an installed app's
first launch ("the very first launch after installing took 1.9 s ... the
antivirus scans the unpacked runtime once"). Once the files have been touched
once, every later launch pays only the scan itself, about 80 ms for 2,000
tracks.

At 20,000 tracks the same effect is large enough to break the measurement
tool: a `--runs 5 backend_start.py` call never got past its first run — the
`/api/library` GET hit its 120 s read timeout. A follow-up single run, made
after that first Defender pass had already happened, measured `library1_ms`
791 ms and `library2_ms` 625 ms: the scan itself scales fine (the synthetic
3-second MP3s parse in well under 0.1 ms each), but a freshly-written
20,000-track library is **unusable for well over two minutes** on this
machine until Windows Defender finishes its first pass over it. This machine
is not the brief's 5-year-old laptop and these numbers are not a validated
budget, but the shape of the risk — a one-off antivirus tax that scales with
file count, not with the app's own code — applies to any Windows machine and
is worth a conscious decision (accept it as documented, or look at excluding
the library folder from the real-time scan in the installer) before treating
a 20,000-track library as routine.

## Mid-range Android profile (`ui.mjs --profile mid-range`, 2026-11-24)

Every speed number on this page so far was measured on a Pixel 9 Pro and a
6-core desktop — both well above the brief's reference device (a Snapdragon
6-series phone, 4 GB RAM, a mediocre 4G connection). `ui.mjs` now accepts
`--profile mid-range` (or `SPITIFO_PERF_PROFILE=mid-range`), applied through
CDP right after attaching: `Emulation.setCPUThrottlingRate` (4x by default,
4-6x via `--cpu-throttle`/`SPITIFO_PERF_CPU_THROTTLE`), `Network.
emulateNetworkConditions` set to Lighthouse's "Slow 4G" preset (150 ms RTT,
1.6 Mbps down, 750 Kbps up), and `Emulation.setDeviceMetricsOverride` to a
412x915 viewport at 2.625 device-scale-factor, with touch forced on. The
printed JSON always carries a `profile` field naming what ran, so a report
never has to be taken on trust. DevTools throttling does not reproduce a
genuinely weaker chip's branch prediction or memory bandwidth — this is a
closer proxy than the Pixel numbers elsewhere on this page, not a substitute
for measuring on real mid-range hardware (still the right next step; see the
device note below).

First measurement, a 300-track local library, the checkout's own build served
by `uvicorn` on loopback and attached to with headless Chrome:

```bash
node scripts/perf/ui.mjs --endpoint http://127.0.0.1:9333 --runs 3 --reload --profile mid-range
```

| Measure | Mid-range profile |
| --- | --- |
| First contentful paint | 1,516 ms |
| Launch to usable (`/api/library` answered + Inicio rendered) | 3,657-3,686 ms |
| Library scroll, 300 tracks, 3 flings | 59.9 fps median, 0.2% dropped, longest frame 33.7 ms |
| Discover map, cold first draw | 1,181 ms (includes the idle-preloaded chunk and `genre-map.json`'s 1,058 ms fetch under Slow 4G) |
| Discover map, warm redraw | 103.8 ms median |
| Discover pan / zoom | 59.6 fps / 58.8 fps, longest frame 32.8 / 33.4 ms |
| "Para ti" panel (the narrow-viewport sheet here) open / close | 33.1 / 32.4 ms median frame |

The library scroll depends on the machine and the Chrome version: on
2026-12-22 the same profile gave 36 fps with v0.9.0's frontend (that week's)
and 29-33 fps with v0.16.0's. Compare two builds measured on the same day.

No warnings; `discoverOnStartup` confirms the map chunk was still preloaded
(`chunkRequested: "at 1535 ms"`) and `genre-map.json` was not fetched before
the first visit to Descubrir, same as on the default profile.

**What this does not cover**: "search to first result" (typing a query and
getting a matched result) has no probe in `ui.mjs` — that number lives in the
separate, backend-only `/api/search?mode=matched` benchmark below ("Música
search"), not in this script, and adding it would be a change beyond the
profile this session added.

**Reading these numbers**: the library scan and every loopback HTTP call run
on this PC's own CPU, not over the emulated link — Slow 4G mostly shows up in
what the WebView itself fetches from the app's origin (chunks, fonts,
`genre-map.json`: see its 1,058 ms fetch above, instant on the default
profile). On the real target device the network affects the Drive path too;
this profile credibly isolates the CPU/parse/paint cost, not a Drive-backed
network cost.

## What makes the library slow

> **Session 20:** fixed on disk. Durations and tags are cached in
> `.spitifo/media-cache.json` (keyed by path, size and mtime) and the folder is
> walked with `os.scandir`, resolving only symlinks. 300 tracks on the PC,
> median of 5 launches of `backend_start.py`: `library1_ms` 342 → 36 ms. The
> numbers below are from before the fix.

With 300 tracks the library drawer takes 400 ms to show its first frame on the
PC (1.1–1.2 s the first time it opens), 700 ms to settle instead of the 280 ms
its transition lasts, and scrolls at 25–32 fps. On the Pixel: 260 ms (0.6–0.7 s
the first time), 470 ms to settle, frames of up to 150 ms while it animates,
and 43–50 fps on a 120 Hz screen. With 13 tracks the same drawer opens in
20 ms on the PC and 49 ms on the Pixel and scrolls at full refresh rate (60 and
119 fps), so the cost grows with the list.
Likely causes, for session 20 (the first review) to confirm with a profile
(the split in session 13 moved this code without changing it, and the drawer
measured the same before and after):

- every track is rendered at once (no virtualisation), and each row is a full
  `Player` with its own `<audio>` element and state;
- the drawer animates `grid-template-rows`, which lays out the whole list on
  every frame; the motion rules allow only `transform` and `opacity`;
- every `Player` subscribes to the shared player state (`watchers`), so one
  change can re-render every row.

## Cold start and the first scan of a real library (2026-11-25)

The 2,000-track measurement from 2026-11-24 has a first run with
`library1_ms` at 13.4 s and the next four at 78–92 ms. That gap is Windows
Defender scanning the files `seed_library.py` had just written, not our scan
code: a fresh library is unusable for as long as the first antivirus pass takes,
and a 20,000-track one broke the measurement tool's 120 s read timeout.

**Decision: accept the cost, do not add an antivirus exclusion.** A per-machine
installer exception would move a one-off, OS-owned delay into a permanent
security hole we would have to maintain and explain. Instead the cold start no
longer waits for it: the backend answers `/api/library` from a SQLite snapshot
(in `<library>/.spitifo/library-snapshot.sqlite3`) while the scan runs in a
thread, marks the response with `X-Spitifo-Library-Pending: 1` when it served a
stale one, and the frontend paints its localStorage mirror with an
"Actualizando biblioteca…" notice and asks again. There is no UI timeout: the
first answer is bounded by `LIBRARY_SNAPSHOT_WAIT_S` (250 ms), not by the scan.
The media cache is also SQLite now (`media-cache.sqlite3`, migrated once from
the old JSON with a single transaction), so a warm scan writes one upsert per
changed file instead of rewriting the whole JSON.

With a freshly seeded 2,000-track library (`seed_library.py --count 2000
--folders 100`) and a fresh data dir, on this machine:

| | first-ever `library1_ms` | median `library1_ms` (snapshot warm) | median `ready_ms` |
| --- | --- | --- | --- |
| before | 19,156 ms | 203 ms | 954 ms |
| after | 349 ms (response marked pending, `count: 0`) | 74 ms (`count: 2000`) | 712 ms |

The first-ever response is bounded by the 250 ms snapshot wait, not by the
antivirus: with a long-lived process the real 2,000 rows arrive ~12 s later,
once Defender's first pass finishes, and the snapshot is saved. `backend_start.py`
kills the process after two back-to-back GETs, so its first-run `count` is 0 by
design — the browser does not do that: it gets the pending header and asks
again. Later launches on the same library read the saved snapshot and answer
in tens of milliseconds. These are checkout measurements, not a validated
budget on the reference laptop.

- **2026-11-25**: JS 400,150 → 402,000 B. The branches merged into the cold
  start work already built at 400,495 B (345 B over the stale budget), and the
  snapshot progress UI, idle scheduling and font preload add the rest. The new
  limit is the measured 401,745 B rounded up; CSS stays at 131,000 B.

### Tags read in parallel (2026-12-11)

The first scan read each file's tags one after another. Opening a file for the
first time costs ~5 ms on Windows, most of it waiting on Defender, so 5,000
tracks took 28 s before the library could show anything (a library with no
snapshot yet waits for the whole scan). `LocalStorage.list()` now reads every
tag the media cache lacks up front, `MEDIA_READERS` (8) at a time, and the
loop after it only hits the cache. Mutagen opens one file per call and the
cache writes are already under `_media_lock`.

`backend_start.py --python`, fresh seeded library with verdicts, empty data
dir, `library1_ms` of the first run (the later runs hit the cache either way):

| Library | Before | After | |
| --- | --- | --- | --- |
| 300 tracks | 3,167 ms | 427 ms | ×7.4 |
| 5,000 tracks | 28,147 ms | 5,795 ms | ×4.9 |

With 8 readers the time per file falls from 5.2 ms to ~1.1 ms in the real
scan (0.4 ms in isolation); what is left is mutagen's own Python, which holds
the GIL. 16 readers measured the same as 8.

### Start-up again (2026-12-12, T86)

Measured on `main` (18a0375), nothing real touched: a frozen sidecar built
from the checkout (`PyInstaller` into a scratch folder), a seeded 300-track
library (`seed_library.py --count 300 --verdicts`), an empty data dir, headless
Chrome for the page, and, for the whole launch, the Tauri shell built into a
scratch target dir with one local change (the library folder read from
`SPITIFO_BENCH_LIBRARY` instead of `%USERPROFILE%\Music\Spitifo`) and
`WEBVIEW2_USER_DATA_FOLDER` pointing at a scratch profile. `ui.mjs --launch`'s
start-up part, medians of 7 runs after one warm-up, A and B interleaved
because this PC drifts by ±100 ms over a few minutes (other sessions compile
and test on it).

| Piece (PC, 300 local tracks) | Before | After | Change |
| --- | --- | --- | --- |
| Launch to the app's navigation (shell + sidecar) | 0.84 s (0.69–0.95) | **0.48 s** (0.44–0.75) | −0.36 s, −43% |
| Launch to usable | 1.21 s (1.12–1.28) | **0.94 s** (0.74–1.09) | −0.27 s, −22% |
| Sidecar alone, `SPITIFO_READY` (frozen) | 0.32–0.36 s | 0.32–0.36 s | same |
| Importing `backend.app.main` from the venv | 0.34–0.43 s | same | same |
| First `GET /api/library`, from navigation | 125–150 ms | same | same |
| First contentful paint, from navigation (WebView2) | 0.40–0.45 s | same | same |

What was found:

- **The shell was the serial part, not the sidecar.** Tauri creates the window
  (so WebView2, about 0.4 s) after the plugins and before the `setup` hook, and
  `backend::start` ran in `setup`, so the sidecar only began once the window
  existed: launch to navigation was the window plus the sidecar. It now starts
  from a plugin (`backend::plugin`, which runs at the end of
  `Builder::build`, before the window) and `setup` only hands the window over
  (`backend::attach`; the thread that reads `SPITIFO_READY` waits on a
  `Condvar` until the window exists, so it works whichever finishes first).
  Same environment, same arguments, same failure messages. Launch to
  navigation went from window + sidecar to the longer of the two.
- **The sidecar no longer dominates.** Frozen, `SPITIFO_READY` takes 0.32–0.36 s
  here (the 1.0 s above I could not reproduce today; a frozen `--help`, which imports uvicorn and
  nothing else, takes 0.17 s). Of the venv's import time, uvicorn (with
  `click` and its reload supervisors, which the app never uses) is 0.17–0.25 s,
  `backend.app.main` about 0.10 s, and 54 ms of that is
  `mimetypes` reading the Windows registry on the first `add_type`.
  `httpx` and yt-dlp are not imported before `SPITIFO_READY`: `httpx` arrives
  with `stream.py` after the first library, yt-dlp after it too. With the
  sidecar overlapped it fits inside the window's 0.4 s, so cutting more import
  time (a stub for `uvicorn.main`, about 45 ms; `mimetypes` in a thread, about
  20 ms) would not move the launch on this PC; both stay undone. On a machine
  where the sidecar takes longer than the window they would.
- **The page does little before its first paint.** CPU profile of the reload:
  30 ms of JavaScript, the main thread idle for the rest; in WebView2's trace
  the renderer's main thread is done at 255 ms after navigation (module
  evaluation 38 ms, layout 25+17 ms) and the first frame waits for the GPU
  process (`RasterDecoderImpl::DoEndRasterCHROMIUM` 172 ms, Dawn worker tasks
  up to 375 ms). A trivial page paints 60–100 ms after navigation in the same
  shell. Stripping every `backdrop-filter`/`filter`/`mix-blend-mode`, every
  `box-shadow`, every gradient or every `@font-face` from the built CSS (one
  at a time, interleaved with the untouched build) did not move the first
  paint; `--renderer-process-limit=1` did not either. Nothing was changed in the
  frontend: the bundle is untouched.
- **Left over:** the 0.4 s of WebView2 creation and the first GPU frame are the
  floor of the launch now (most of the 0.94 s); the page's own
  JavaScript and the first `/api/library` (125–150 ms, owned by the library
  snapshot work) are under it.

To repeat this without the installed app: build the sidecar with
`python -m PyInstaller desktop/sidecar/spitifo-backend.spec --distpath <scratch>/dist --workpath <scratch>/work`,
build the shell with `CARGO_TARGET_DIR=<scratch> cargo build --release` from a
copy of `desktop/src-tauri` (the copy's `tauri.conf.json` with `resources`
emptied and the library line changed as above), put `backend/`, `frontend/`
and `ffmpeg/` next to the `spitifo.exe` it produces, and run
`node scripts/perf/ui.mjs --launch <that exe>` with `SPITIFO_DATA_DIR`,
`SPITIFO_CACHE_DIR`, `SPITIFO_TEMP_DIR` and `WEBVIEW2_USER_DATA_FOLDER` set to
scratch folders.

### Repeated `/api/library` requests skip the folder walk (2026-12-12, T84)

Every `/api/library` signed the whole folder (`LocalStorage.fast_signature()`
walks it with `os.scandir`) to learn whether the served snapshot was still
valid — with 5,000 songs that floor is ~100 ms per request, even when the
answer is a 304. The snapshot state now reuses the last signature it proved
in this process for at most `LIBRARY_SIGNATURE_TTL_S` (2 s): inside the
window the stored body and its ETag are served as they are, with no walk at
all. There is no file watcher (there is no inotify on Android through
Chaquopy), so a change made outside the app — a file added, deleted or
retagged in the folder, a new `fileinfo-*` or `silence-*` state file —
shows up when the window expires and the next request signs again, as late
as ~2 s after the last walk. Writes made by the app itself never wait:
`LocalStorage` carries a signature *generation* that rises on `put_file`,
on a verified `delete` and on `fileinfo-*`/`silence-*` state writes, and a
changed generation invalidates the reuse at once (the generation is read
before signing, so a write mid-walk also forces the next request to sign
again). An empty snapshot is never served from the reuse, a storage switch
forces a fresh walk, and storages without a generation (Drive) keep signing
on every request, as before.

Seeded library (`seed_library.py --count 5000 --folders 250`), backend
started the way `scripts/dev/app-check.py` starts it, warmed until the
library answered fresh (5,000 tracks), then 7 requests each way; medians:

| `GET /api/library?shape=compact` (5,000 tracks) | Before | After |
| --- | --- | --- |
| Plain | 106.19 ms | 4.48 ms |
| `If-None-Match` (304) | 93.41 ms | 2.36 ms |

The conditional runs include two 18–23 ms outliers on a loaded machine; the
median is what the window buys: the 304 now comes from memory instead of
from a fresh signature over 250 folders.

### A new folder shows its songs before their tags are read (2026-12-12, T85)

A folder with no snapshot yet (or an empty one) made `/api/library` wait for
the whole scan, and reading the tags is the slow part: the list stayed a grey
skeleton and nothing could be played. Now `_LibraryState._refresh` walks the
folder once (`LocalStorage.signed_scan()`: the walk and its signature come
from the same pass) and, when at least `LIBRARY_PARTIAL_MIN_UNREAD` (200)
files have no tags in the media cache, publishes a *partial* list before the
tag readers start. The first response is built from that walk and the media
cache alone (`LocalStorage.unread_files()`, no mutagen): every file is a row
in the library's final order (newest first, ties in key order), the rows whose
tags are not cached yet carry `unread: true` and no title, artist, album or
duration, and the interface takes title and artist from the file name and its
folder, as it already does for any file without tags. The response is marked
`X-Spitifo-Library-Pending: 1` as before and adds
`X-Spitifo-Library-Progress: <read>/<total>`; the compact shape lists
`unread` as one more column in its own `fields`, and the classic shape adds
the key only to those rows, so an old frontend ignores both. The tag readers
(`_read_missing_media`, 8 threads) start once the first partial answer is
out (or after 1 s, if nobody asks), and each later request rebuilds the list
from the cache, so rows complete themselves. The final answer is byte for
byte the one the scan gave before, with the same order, so no row changes
place. Only an *empty* snapshot takes this path: an already-read library, a
snapshot with new songs in it (it keeps serving the stale snapshot as
pending, as in T84), fewer than 200 unread files and storages without
`signed_scan` (Drive) behave exactly as before.

In the frontend `loadLib.js` asks again about every 1.2 s while the read
count rises (without spending retries or growing the wait; a stuck count
falls back to the old backoff and its limit) and keeps the partial rows out
of the localStorage mirror. `LibraryStrip` says «Leyendo tus canciones ·
1.240 de 5.000» on one line over a thin bar, so the floating strip covers
nothing (the count is hidden from the screen reader, which hears the
start and the end) and then «Biblioteca lista · 5.000 canciones» for 2.5 s.
`SongRow` shows an unread row with «–:––», «<artista> · leyendo…» (in the
table, «leyendo…» in the album column) and a grey cover, and the row plays at
once: the engine already takes the duration from the audio element when the
entry has none.

Seeded library (`seed_library.py --count 5000 --folders 250`), the backend
started the way `scripts/dev/app-check.py` starts it, an empty data dir and no
snapshot for each run, 5 runs each (medians, min–max); times from the launch
of the process, `GET /api/library?shape=compact`:

| 5,000 songs, new folder | Before | After | Change |
| --- | --- | --- | --- |
| Backend ready (`SPITIFO_READY`) | 672 ms (625–734) | 563 ms (562–610) | same |
| First rows, from launch | 3,672 ms (3,594–4,062) | **750 ms** (734–813) | −2.9 s, ×4.9 |
| First request alone | 3,047 ms (2,922–3,328) | **187 ms** (156–204) | −2.9 s, ×16 |
| Last row complete, from launch | 3,672 ms (same answer) | 4,188 ms (3,985–4,484) | +0.5 s |

The complete library arrives ~0.5 s later than before: the polls and the
partial lists compete with the readers for the GIL, and the partial answers
are ~30 KB bigger than the final one. The first run right after seeding (Windows
Defender's first pass over the freshly written files, an earlier build of this
change) went from 9.1 s to the first rows to ~1.0 s, and the full list at
9.6 s. Captures of the library screen at 390 and 1280 px (first paint,
mid-read, done, after) were taken with Playwright against the seeded backend.

Size: JS 583,158 → 584,173 B (the budget is 584,000: 173 B over, left for
the owner, `budgets.json` untouched); CSS 198.4 → 198.8 KiB (budget 199.2).

## Música search (2026-11-20)

`_search_matched` used to wait for iTunes before searching YouTube, although the
YouTube search only depends on the query; both start together now. The
matcher's YouTube search reuses `YoutubeDL` instances from a small pool (3)
instead of building one, with its certificates and a new TLS connection, per
search, and one is prepared four seconds after start.

| `/api/search?mode=matched` (PC, server, two cold starts) | First after start | Next |
| --- | --- | --- |
| Before | 2.9-3.5 s | 1.8-1.9 s |
| Now | 2.0 s | 1.3-1.4 s |

The candidate count stays at 40: 20 would save another ~0.5 s but would match
fewer album tracks.

Searches in the other modes (YouTube, Archive) had no cache: repeating one
cost the whole yt-dlp search again. The answer is now kept for 5 minutes
(`_SEARCH_ALL_CACHE`, 32 queries, the same window as the YouTube candidates;
an empty answer is not kept). Same PC, three queries, 2026-12-11:

| `/api/search?mode=catalog` | Before | After |
| --- | --- | --- |
| Same query again | median 1,161 ms (879-1,262) | median 1.4 ms (1.1-18.8), ×800 |

## Size

### Frontend bundle

`npm run build` in `frontend/` wrote one script and one stylesheet at v0.3.0
(Vite, no code splitting):

| File | Raw | gzip -9 |
| --- | --- | --- |
| `index-*.js` (React, Phosphor icons, the whole UI in `main.jsx`) | 314,126 B | 88,464 B |
| `index-*.css` | 52,787 B | 11,115 B |
| Fonts (Figtree and Outfit, latin and latin-ext woff2) | 77,548 B | — |

Since session 13 the UI is split into modules and the build writes one script
per lazily loaded part. Only the entry is in `index.html`; the download view is
requested while the first render runs, and the library and the settings dialog
when the app is idle:

| File | Raw | gzip -9 |
| --- | --- | --- |
| `index-*.js` (React, Phosphor icons, the shell, the player engine, mini-player and video host) | 214,071 B | 64,421 B |
| `DownloadView-*.js` (search, result cards, downloads) | 65,345 B | 17,925 B |
| `StorageDialog-*.js` (storage dialog, YouTube cookies) | 20,704 B | 5,918 B |
| `Library-*.js` (library drawer) | 8,691 B | 2,766 B |
| `Player-*.js` (shared by the results and the library) | 4,892 B | 1,995 B |
| `GoogleDriveLogo.es-*.js` (an icon both lazy parts use) | 3,576 B | 1,327 B |
| **All scripts** | **317,279 B** (+1.0%, chunk overhead) | 94,352 B |
| `index-*.css` (unchanged: every stylesheet is imported by the entry, in the old order) | 52,787 B | 11,115 B |

With the smaller first script, the PC starts faster: on the same installed
app with 300 tracks, `/api/library` is requested at 188 ms instead of 276 ms,
first contentful paint is at 444 ms instead of 468 ms and launch to usable
takes 2.88 s instead of 2.99 s (medians of `ui.mjs` runs: three of the split
build and two of `main`, leaving out its first run, which read the freshly
seeded files while the antivirus scanned them; both builds were swapped into
the same install). Taps, mode switches and the library drawer did not change.

On the Pixel (302 local tracks, release APKs built with
`-Pspitifo.inspectable=true` from `main` before and after the split, installed
over each other) heat decided the numbers, not the split: the phone reached
thermal status 1 within the first pair of runs, and the build measured second
in a pair was always the slower one. With the old build first, the split took
about 90 ms longer to show the library (320 → 414, 879 → 975 and 808 → 894 ms);
with the split first, the old build took 358 ms longer (397 → 755 ms) and
scrolled slower (27 → 20 fps). To take heat out of it, the same comparison ran
on the PC with the CPU throttled 4× through DevTools and the order alternated
(A B B A A B): the split opened the library in 752 ms against 777 ms, settled
in 1,123 against 1,186 ms and scrolled at 12.2 against 11.8 fps. No budget got
worse.

Lessons for the next comparison on the phone: alternate the order, let it cool
to thermal status 0 before each run (`adb shell dumpsys thermalservice`), and
keep in mind that charging over USB keeps the battery around 38 °C. A build
made from the checkout needs `versionCode` raised to the installed one (300 for
0.3.0, see `scripts/set_version.py`) or `adb install -r` refuses it as a
downgrade; never uninstall instead, it wipes the app's data.

The limits count raw bytes: everything runs from disk, so what costs time is
what the WebView parses, not what crosses a network.

The first raise came with the motion system (session 16). Session 15 had left
1.2 KiB of script and 0.3 KiB of stylesheet. The motion system first paid for
itself where it could: twenty keyframes became eleven (`rise`, `pop` and
`leave` take their distance or scale from a variable), 1,727 B down to 845 B,
of which 223 B went back to registering those variables. What was still over
is the price of the feature: the View Transition rules for the mode switch
(about 1 KB of CSS) and the code that runs it (about 1.3 KB of JS). The
limits went up by just that, rounded to the next thousand bytes:

| Bundle | `main` before | Session 16 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 338,767 B | 340,097 B (+1,330) | 340,000 B | 341,000 B |
| CSS | 57,677 B | 59,710 B (+2,033) | 58,000 B | 60,000 B |

The second raise came with Listen (session 17). Removing the library drawer
paid for part of it, and the first script shrank from 233 to 231 KB, but the
screen itself (tabs, search, virtual lists, the editable queue) is a new 22 KB
lazy chunk. Its icons are inline paths, not Phosphor components, which saved
about 18 KB:

| Bundle | `main` before | Session 17 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 340,097 B | 349,122 B (+9,025) | 341,000 B | 350,000 B |
| CSS | 59,710 B | 60,665 B (+955) | 60,000 B | 61,000 B |

The third came with "Ahora suena" (session 18). The view and its stylesheet are
a lazy chunk preloaded when the app is idle, so the first stylesheet did not
grow and the first script grew 2.2 KB:

| Bundle | Before | Session 18 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 349,122 B | 360,473 B (+11,351) | 350,000 B | 361,000 B |
| CSS | 60,665 B | 65,818 B (+5,153) | 61,000 B | 66,000 B |

The fourth came with playlists (session 19); the first script grew 0.7 KB and
the rest is in Listen's lazy chunks:

| Bundle | Before | Session 19 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 360,473 B | 373,444 B (+12,971) | 361,000 B | 374,000 B |
| CSS | 65,818 B | 69,066 B (+3,248) | 66,000 B | 70,000 B |

Session 20 (the first speed and size review) starts from here: Listen, "Ahora
suena" and playlists added 31 KB of JavaScript and 9 KB of CSS over sessions
17–19, nearly all of it in lazy chunks.

Session 20 then removed the Phosphor components (each one carries all six
weights) in favour of inline paths: all JavaScript 373,651 → 288,038 B, the
first script 234,248 → 191,235 B. The JavaScript limit went **down** to
295,000 B; CSS was unchanged (69,066 B of 70,000 B).

The Listen home (search with grouped results, the home sections, the pages
and their history stack) raised both limits. Almost all of it is the lazy
Listen chunk (11.9 → 32.8 KB of script, a 16.0 KB stylesheet loaded with it);
the first script grew 0.8 KB (the history tracker and `play(track, {at})`) and
the first stylesheet shrank 1.3 KB (the old tabs and search bar). The queue
code now only loads with "Ahora suena":

| Bundle | Before | Listen home | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | about 294,600 B | 316,058 B (+21,400) | 295,000 B | 317,000 B |
| CSS | about 70,750 B | 85,232 B (+14,500) | 71,000 B | 86,000 B |

The genre map (session 22) is a lazy Discover chunk; its data file
(`genre-map.json`, 89 KB gzip) is fetched when Discover opens and is not part
of these bundles:

| Bundle | `main` before | Session 22 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 316,465 B | 337,786 B (+21,321) | 317,000 B | 339,000 B |
| CSS | 85,232 B | 91,766 B (+6,534) | 86,000 B | 93,000 B |

Recommendations (session 23) live in the same lazy Discover chunk, which grew
from 21.3 to 48.4 KB of script and from 6.5 to 18.0 KB of CSS: the "Para ti"
sheet and panel, their pointer gestures, the store and the camera's obstacle
for the panel. The first script and stylesheet did not grow. Session 24 should
look at trimming this chunk first:

| Bundle | `main` before | Session 23 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 337,786 B | 366,005 B (+28,219) | 339,000 B | 367,000 B |
| CSS | 91,766 B | 103,358 B (+11,592) | 93,000 B | 104,000 B |

Session 24 split "Para ti" out of the Discover chunk, so the first visit to
Descubrir downloads 32.3 KB of script and 8.2 KB of CSS instead of 48.4 and
18.0 KB; "Para ti" (19.2 KB and 8.8 KB) loads next to the map's data, and its
panel shows a static frame (`ForYouSlot`) until it arrives. The split costs
3.7 KB of script in total (the static frame, the panel measurements both chunks
share in `frame.js`, and the chunk's own wrapper); the CSS came out 1 KB
smaller:

| Bundle | `main` before | Session 24 | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 366,005 B | 369,716 B (+3,711) | 367,000 B | 371,000 B |
| CSS | 103,358 B | 102,395 B (−963) | 104,000 B | 103,000 B |

The redesign's navigation shell (four tabs with one page stack, the phone tab
bar and floating mini-player, and on a desktop the left nav, top bar and
floating player bar) replaces the old header pill, theme switch and icon rail,
and adds the stores that let the shell outlive a screen (downloads, search text,
theme) and the pure navigation helpers. Net of the deletions (and of its size,
performance and motion review) it adds 4,617 B of
script and 166 B of style; only the script needed a new limit:

| Bundle | Before the shell | After | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 370,415 B | 375,032 B (+4,617) | 371,000 B | 376,500 B |
| CSS | 98,055 B | 98,221 B (+166) | 103,000 B | 103,000 B |

The unified Buscar (one search field, library hits as you type, result rows
that become a table on a desktop, truthful verdict pills, the download ring, the
result ficha and the resolution menu as sheets on the navigation stack) replaces
the old cards, controls, status chip, per-card preview player and verify panel.
Net of the deletions (and of its size, performance and motion review) it adds
1,643 B of script and 1,014 B of style; only the script needed a new limit.
Buscar's stylesheets and the storage section's (now loaded with Ajustes) also
left the render-blocking first stylesheet: it went from 59,397 B to 40,678 B,
and the lazy Buscar chunk now carries 18,957 B of style and 34,766 B of script:

| Bundle | Before Buscar | After | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 375,032 B | 376,675 B (+1,643) | 376,500 B | 377,700 B |
| CSS | 98,221 B | 99,235 B (+1,014) | 103,000 B | 103,000 B |

The redesigned Inicio and Tu biblioteca (the Mezcla record with endless mixes,
shelves and card grids that load in steps, the Todas tus canciones page with a
table on a desktop, grouped library search with a best-result card, and covers on
the song rows) replace the old feed, the full-library root and the group rows.
Net of the deletions (and of its size, performance and motion review) it adds
4,724 B of script and 1,021 B of style; only the script needed a new limit. The
stacked pages (`Pages.jsx`, `pages.css`) are now their own lazy chunk, preloaded
when the app is idle, so Inicio's stylesheet went from 14,123 B to 11,394 B (plus
893 B of chips shared with Buscar) and the pages chunk carries 11,625 B of script
and 4,165 B of style; the render-blocking first stylesheet is 40,223 B. Rows with
a cover (only videos have one in a real library; the test library gives 100 of
341 tracks one, 480x360, 19 KB) cost frames on a fast scroll: at 4x CPU
throttling 1.5–4.4% of the frames of a 2,900 px/s scroll took two refreshes
(one first pass took 83 ms) against none with the images hidden, and none at 1x.
`/api/audio` now sends `Cache-Control: private, max-age=604800` for the `.jpg`
so a row that mounts again does not ask for it again; the real fix for covers is
a ~100 px thumbnail from the backend:

| Bundle | Before Inicio and Tu biblioteca | After | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 376,675 B | 381,399 B (+4,724) | 377,700 B | 381,850 B |
| CSS | 99,235 B | 100,256 B (+1,021) | 103,000 B | 103,000 B |

The review of that change measured two things on 3,000 rows with a cover on
every row, at 6x CPU throttling on a desktop viewport. Todas tus canciones
dropped 5–16% of its frames in a 2,900 px/s scroll: every mounted row rendered
again on each row crossing (the play callback was a new function each time, so
nothing could be memoized) and each cover that landed repainted the list. Rows
are now `memo`ized with stable props, and while the list moves faster than
2 px/ms (taken over 60 ms, so a 100 px wheel notch cannot reach it) the covers
are not painted until 140 ms after it slows: 0.3–2.4% dropped, against 0–0.3%
with no covers at all and 0% on the phone at 4x. Opening a page before its chunk
had loaded left 6–8 blank frames on a desktop; it now waits for the chunk with
the screen still showing (0 frames).
The second lever was the minifier: terser (`build.minify`, two passes) gives
5,304 B less than esbuild on the same code, 4,883 B from terser itself and 421 B
from the second pass, for about 2 s more of build time. The JavaScript limit
now has 518 B of headroom instead of 451 B, with the review fixes (+287 B)
included:

| Bundle | After Inicio and Tu biblioteca | After the review | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 381,399 B | 376,382 B (−5,017: +287 fixes, −5,304 terser) | 381,850 B | 376,900 B |
| CSS | 100,256 B | 100,129 B (−127) | 103,000 B | 103,000 B |

The pages of an album, an artist and a list, the track menu, the list menu and
the playlist picker (one `Detail` page with a sticky side column and a table on a
desktop; menus and sheets that are entries of the navigation stack, so opening
one does not touch the rows) replace the old detail page, the menu drawn inside
the row and the picker's own dialog. Net of the deletions it adds 3,972 B of
script and 898 B of style (CSS stays under its limit); the new `Popover` and
`Overlays` chunks load when the app is idle, so the first script went down by
121 B. Opening a menu costs about the same main-thread time as before (a
13–21 ms task at 4x CPU throttling on Inicio, 11–17 ms on a 3,000-row Todas tus
canciones; the old row menu: about 13 ms), and dragging a row of a 300-row list
at 4x drops no frame over 33 ms on the phone viewport and one of 33 ms on the
desktop one:

| Bundle | After the review | After the pages and menus | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 376,382 B | 380,348 B (+3,966) | 376,900 B | 380,850 B |
| CSS | 100,129 B | 100,941 B (+812) | 103,000 B | 103,000 B |

The review of that change found one regression and fixed it with the rest of
its findings. The rows of a list were not memoized: the drag props were a new
object per row on every render, so each row that entered the window rendered all
of them, and a 300-row list scrolled with 23% more main-thread time than the old
page. They are now the same object between renders while nothing is dragged
(script time per fling of the 300-row list at 4x: 1,066 ms to 545 ms, main-thread
task 2,990 ms to 2,550 ms). `Popover` moved into the `Sheet` chunk (one chunk
less), the `songs` text and the menu and picker styles were written once, and
the menu styles load only with the menus, not with Buscar. The popover no longer
locks the scroll: it closes when the page scrolls, so the reserved scrollbar
gutter, which left a 10 px strip outside every full-screen scrim, is gone. The
fixes net -6 B of script and -86 B of style, and the JavaScript limit went down
from 380,900 B.

"Ahora suena" is one pane for every width: a full-screen view on a phone, a column
beside the pages on a desktop (and, wide, over them), with the Cola and Ficha tabs.
Its code lives in the `NowPlaying` chunk (13,189 B of script and 7,621 B of style,
from 7,395 B and 5,199 B for the old full-screen view), which loads when the app is
idle, so the always-parsed bundle only grew by 2 KB of script and 0.4 KB of style.
The review of that change measured one real cost and two sizes:

- **Expanding and collapsing the column** went through a View Transition that
  animated the pane's `width` and `height`, so every one of its 28 frames was a
  main-thread layout. At 4x CPU throttling a toggle cost 246 ms of main thread in
  the 900 ms after the click (72 ms in the first 120 ms, a 27 ms task, one dropped
  frame) and at 6x two dropped frames. It now reuses the fade the tabs use: 108 ms,
  30 ms in the first 120 ms, a 14 ms task, 0-1 dropped frames at 4x (re-run for
  the final build on a slower session: 419 ms, 99 ms, 45 ms and 1 dropped frame
  with the transition against 122 ms, 33 ms, 14 ms and 0 without). What is lost is
  the box morphing from column to page; the page changes at once and its content
  fades in. Reduced motion is unchanged.
- **The wide view** kept painting the pages behind it, which showed in the 12 px
  gap above and below the player bar and cost a third of its idle main-thread time
  at 4x (149 ms to 100 ms per 1.5 s). `.screens` is now `visibility: hidden` while
  wide: it stays laid out, so the scroll position survives.
- **The stylesheet** was 1,780 B over its limit. `lightningcss` as the CSS minifier
  gets it down by 1,952 B, but only with `build.cssTarget: "chrome111"` (the floor
  `color-mix()` already sets): with Vite's default target it lowers `inset` to four
  properties and the CSS gets 1.9 KB bigger. All 38 `color-mix()` calls are still
  in the built CSS. The dropped transition took 520 B more.

Opening the pane on a phone at 4x takes 214 ms of main thread (the old full-screen
view: 302 ms) and closing it 203 ms (210 ms); docking the column on a page costs
46 ms whatever the page (a 3,000-row list included, because the lists are
virtual); a track change re-renders the pane once, and the tick only the bar's
scrubber. The second `initials` and `becauseText`, and the two tab buttons of the
bar, went into one each (-370 B of script together with the transition code).

| Bundle | After the pages and menus | PR 6 before the review | After the review | Old limit | New limit |
| --- | --- | --- | --- | --- | --- |
| JavaScript | 380,348 B | 388,804 B (+8,456) | 388,434 B (+8,086) | 380,850 B | 388,950 B |
| CSS | 100,941 B | 104,780 B (+3,839) | 102,380 B (+1,439) | 103,000 B | 103,000 B |

The JavaScript limit is the measured size plus 500 B, rounded up to 50.

Descubrir and Ajustes (the map card with labels and rings in the colour of their
genre, the "Para ti" sheet and panel, and Ajustes as one page of sections) restyle
two screens that already had their structure, so the change is mostly deletions.
The sliding pill behind the old segmented controls (`.segs` and
`useSlidingPill`) is gone: the tabs of "Para ti" and the two choices in Ajustes
are the shared `.chip`s. The Ajustes rules (1,308 B of `.settings*`) left the
render-blocking first stylesheet for the Settings chunk, the Phosphor glyphs that
chunk carried became five stroke glyphs of the shared set, and the toast
Descubrir drew for itself is the provider's one (`NoticeProvider`). The labels of
the map are drawn in their genre's colour with a guard: the fit view still
labels 100 genres against 103 before (97%; the guard is 85%, and below it the
biggest tier would fall back to the text face). Net of the deletions it takes
2,345 B of script and 363 B of style off the totals, and the first stylesheet is
2,222 B smaller, so neither limit moves:

| Bundle | PR 6 after the review | After Descubrir and Ajustes | Limit | Headroom |
| --- | --- | --- | --- | --- |
| JavaScript | 388,434 B | 386,089 B (−2,345) | 388,950 B | 2,861 B |
| CSS | 102,380 B | 102,017 B (−363) | 103,000 B | 983 B |

| Chunk | Before (script / style) | After (script / style) |
| --- | --- | --- |
| `index-*` (first script and render-blocking stylesheet) | 229,881 B / 39,131 B | 229,930 B / 36,909 B |
| `SettingsView-*` (Ajustes) | 14,734 B / 2,873 B | 12,106 B / 4,723 B |
| `DiscoverView-*` (the map) | 23,505 B / 7,074 B | 23,561 B / 7,615 B |
| `ForYou-*` ("Para ti") | 18,700 B / 8,245 B | 18,727 B / 7,713 B |
| `chips-*` (shared) | — / 897 B | — / 897 B |

The measured size plus 500 B is 386,589 B of script and 102,517 B of style, both
under their limits, so `scripts/perf/budgets.json` is unchanged (lowering the
script limit to keep the gain is a separate decision). Nothing new is fetched
when Descubrir opens: the map's data and `/api/discover` load as before.

The review of that change measured the map's draw time per frame at 4x CPU
throttling, against the build before it:

| Gesture | PC before | PC after | Phone before | Phone after |
| --- | --- | --- | --- | --- |
| Pan fling | 5.5 ms | 6.3 ms | 4.9 ms | 5.1 ms |
| Wheel zoom (PC) / pinch zoom (phone) | 9.0 ms | 8.7 ms | 8.2 ms | 9.1 ms |
| Fit | 9.4 ms | 10.4 ms | 7.7 ms | 7.9 ms |

Coloured label text adds about 0.5 ms per frame. No frames drop beyond the old
build at 1x or 4x; at 6x both builds sit at the 16.7 ms edge. "Para ti" and
Ajustes cost the same as before, and the row that folds on dismiss has no frame
over 50 ms at 4x or 6x. The review fixed two things:
- The phone's full-bleed margin moved from the Descubrir screen to the map. A
  wider screen box made the tab View Transition scale the old screen by 0.91 or
  1.10 for about 120 ms.
- The row menu of the half-open "Para ti" sheet now opens upward when the tab
  bar would cover it.

Those fixes add 133 B of script and save 53 B of style.

The file verdict (PR 8: a verdict and its provenance stored per download, real
covers for audio, the genre card in Ahora suena, and the pills, the liner, the
file sheet, the chip and the bar that read them) is the last piece of the
redesign and the one that adds code instead of replacing it: five features that
were hidden until the data existed. Nothing new is fetched on a cold start and
no chunk is added to what opens first; the Ahora suena chunk asks for
`/api/artist/genres` when its card mounts and for `genre-map.json` (189 KB, once
per session) only if that answer has genres.

| Bundle | After Descubrir and Ajustes | After the file verdict | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 386,222 B | 392,865 B (+6,643) | 388,950 B | 393,400 B |
| CSS | 101,964 B | 104,067 B (+2,103) | 103,000 B | 104,600 B |

Both limits are the measured size plus 500 B, rounded up to 50. The script grew
by 6.6 KB across the five units (+307 B for the covers, +2,359 B for the genre
card, +3,988 B for the pills, liner, file sheet, chip and bar): the pure module
for the verdict texts and pills (`fileCheck`), the file sheet, the chip, the bar
pill, the genre card and its map matching (`genreChips`), and the wiring in the
rows, tables, liner and menu. The CI count adds every `.js`, so code that sits
in a lazy chunk counts in full. The `.vb` rules left the Buscar stylesheet for a
shared one (`shared/verdict.css`), so library rows do not import Buscar, and the
session-only store of library verdicts and the old pill and labels in
`download/` are gone. One tiny shared chunk (`genreRequest-*`) appeared because
Ahora suena, Buscar and Descubrir now all import the genre request slot.
After the review the verdict sentences moved from `fileCheck` to `fileText`,
which only the file sheet, the album liner and Ahora suena import: the boot
chunk is 1,044 B lighter for the same total, and the file sheet and the Ahora
suena card share one `.dfacts` block (CSS −200 B).

**Payload.** The per-file summary rides on `/api/library` and is written to
`localStorage` as well, so every byte is paid twice. Measured on a 3,000-track
library (`seed_library.py`, local SSD, Windows), compact JSON as served:

| `/api/library` | Bytes | Per file |
| --- | --- | --- |
| No records, no covers (a library from before PR 8) | 808,165 B | 269 B |
| + `thumb_key` and `thumb_s` on every row | 950,165 B (+142,000) | +47 B |
| + `verdict`, `meta_src`, `file_src` on every row, `real` on 12 % | 1,155,205 B (+205,040) | +68 B |

A file without a record gets no new field, so a legacy library is served the
exact bytes it was served before. The URLs, the matched title, the score and the
time stay in the shard: sending the full record would have cost about 450 B per
file. On the server `load_fileinfo` parses the 910 KB of shards in 18.5 ms and
the join takes 1.9 ms (3,000 records; the media scan itself is unchanged: 1.44 s
cold and 149 ms warm for 3,000 tracks). With both covers on every track the
folder lists 9,000 files. Covers are listed without a media-cache entry (there
is nothing to read in them), which keeps `media-cache.json` at the size of the
tracks alone (0.44 MB instead of 1.33 MB) and the warm scan at 172 ms instead of
233 ms (review numbers, same machine); the rest of the extra is the directory
entries, not the join. The iTunes cover fetch starts when yt-dlp starts and is
awaited only when the audio is ready, with a 5 s cap, so a slow CDN does not hold
a finished download. On Drive the records come from the 30-second
cache and one small file per device and month: a record is about 300 B, so a
download rewrites only its own month (25 KB at 83 records; the 3,000 records
above are 910 KB over the months they span).

**Covers on Drive.** Each cover is its own index entry, and every write
re-uploads the whole per-device index. The real `LibraryIndex` classes, 3,000
tracks:

| Index | Size | `to_bytes` | `from_bytes` |
| --- | --- | --- | --- |
| Audio only | 1,020,027 B | 45 ms | 33 ms |
| + 200 px cover | 1,911,027 B | 92 ms | 81 ms |
| + 200 px and ~100 px | 2,805,027 B | 151 ms | 130 ms |

At 300 tracks (the Pixel runs) the three sizes are 102 KB, 191 KB and 281 KB. A
download writes the audio and its two covers in one `put_files` call, so the
index goes up once (2.8 MB at 3,000 tracks) instead of three times in a row.
The covers themselves are 13.9 KB (200 px) and 5.3 KB (~100 px) from the iTunes
CDN (one cover measured during the design), about 57 MB for 3,000 tracks; they
are only fetched for downloads with an iTunes ficha, and rows ask for the small
one only.

**Genres.** `GET /api/artist/genres` reads the profiler's stored records through
the cache `/api/discover` already uses: a warm call is a dictionary lookup and
the credit split. It never starts the profiler and never touches the network.

The browser pass at 1x and 4x CPU throttling (frame times of the new table
column and pill cells, the fast-scroll gate with real covers, opening Ahora suena
with the chip) belongs to the review of the PR and is not in these numbers.

**Buscar portadas.** The opt-in tool that finds covers for files downloaded
before covers were stored (a «Portadas» card in Ajustes, the tool itself in its
own `CoverFinder-*` chunk) is new code, not a replacement. Nothing loads on a
cold start or when Ajustes opens: the chunk is fetched when the button is
pressed (or hovered on a desktop).

| Bundle | After the file verdict (`main`) | After Buscar portadas | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 392,865 B | 401,845 B (+8,980) | 393,400 B | 402,350 B |
| CSS | 104,067 B | 107,857 B (+3,790) | 104,600 B | 108,400 B |

Both limits are again the measured size plus 500 B, rounded up to 50. The
`CoverFinder` chunk is 7,504 B of script and 3,737 B of style; the card and the
lazy import add 1,476 B to the Ajustes chunk. The CI count adds every `.js` and
`.css`, so the lazy chunk counts in full even though most sessions never load
it. On Drive, each confirmed cover is one `put_files` of its two sizes, so one
index write per file, the same as a download.

**Fixes from the v0.7.0 phone pass.** The track menu header now draws the
stored cover, and the yt-dlp verdict compares the video with the chosen iTunes
ficha instead of the typed query. JS 401,845 -> 401,877 B (+32, all in the lazy
`Overlays` and `PlaylistPicker` chunks; boot unchanged), CSS unchanged, limits
unchanged. The menu asks for the same 100 px URL the row already loaded, so it
adds no request: one cover request of 4,665 B with or without the fix. Time from
tapping «...» to the sheet painted (headless Chrome, 390x844, warm median of 8,
two runs per build), `main` -> fix: 23-33 -> 30 ms at CPU x1, 36-38 -> 34-37 ms
at x4, within this machine's noise. The verdict change is a string comparison
at download time and costs nothing measurable.

On the Pixel 9 Pro (Android 16, Google Drive library of 2 tracks), with
inspectable release builds of `main` and the fix stamped 0.7.0. The menu is timed
from the tap on «...» to the sheet painted, 11 warm opens per batch:

| Pixel 9 Pro | `main` | Fix |
| --- | --- | --- |
| Menu open, warm median per batch | 31.8 / 36.3 ms | 30.7 / 33.3 / 38.2 ms |
| Cover requests in the session | 4 | 4 |
| Launch to usable (`ui.mjs --adb`) | 1,710 ms | 1,678 ms |
| Tab switch, content shown (library / discover / search) | 74 / 80 / 84 ms | 70 / 76 / 72 ms |

The 4 cover requests are the Inicio cards (200 px) and the rows (100 px). The
menu header reuses the row's cover and adds no request.

**Full albums.** The «Álbumes» shelf in Buscar (Música mode), the album sheet
with the real tracklist and per-track matching, and the download queue (two at a
time) with its pill in the shell are new code, not a replacement. The shelf ships
with the Buscar chunk. The album sheet and the Descargas sheet wait in an
`AlbumSheets-*` chunk, fetched when an album card or the pill is hovered or
focused. Only the pill, its small store and its styles load at start-up: the
boot script grows by 3,363 B (234,510 B to 237,873 B). The album search runs in
parallel with the song search, with its own abort, so it never delays the
results. The download function moved into a `downloadTrack-*` chunk shared by
the result rows and the queue, so a track's ring shows the same state wherever
it appears.

| Bundle | `main` before | Full albums | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 402,343 B | 417,275 B (+14,932) | 402,350 B | 417,800 B |
| CSS | 107,857 B | 115,384 B (+7,527) | 108,400 B | 115,900 B |

| Chunk | Size |
| --- | --- |
| `AlbumSheets-*` (album sheet and Descargas sheet) | 8,383 B of script, 4,777 B of style |
| `downloadTrack-*` (shared by the rows and the queue) | 5,716 B of script |

Both limits are again the measured size plus 500 B, rounded up to 50. The CI
count adds every `.js` and `.css`, so the lazy chunk counts in full even though
most sessions never load it.

**Full albums: Escuchar.** The album page orders its rows by disc and track
number. Files downloaded before the feature keep today's order, after the
numbered ones. The page asks `/api/album/{id}` once per album per session for
the real tracklist. Tracks without a matching library entry show up as
rows that do not play, in their disc position, with a Descargar button that
opens the album sheet from any tab. Nothing is fetched on a cold start or
outside an album page with an id, and an error or being offline leaves the
list as it was. The missing row lives in its own module in the pages chunk,
so the boot script only grows by 752 B: the disc order, the three new entry
fields and the App-level sheet.

| Bundle | Before | Full albums: Escuchar | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 417,275 B | 422,157 B (+4,882) | 417,800 B | 422,700 B |
| CSS | 115,384 B | 115,872 B (+488) | 115,900 B | 116,400 B |

Both limits are again the measured size plus 500 B, rounded up to 50.

**Downloads that are not lost: frontend.** The client-side queue (two downloads
at a time, its own runner and its own retry) is gone. The frontend now mirrors
the one persisted queue in the backend: one poller reads `/api/downloads` every
second while something is queued or running, every ten seconds while the
Descargas sheet is open, and not at all otherwise. A dropped request marks the
mirror offline and retries at 1, 2, 4, 8 and 15 s instead of calling the download
failed; the pill says «Sin conexión · en pausa», the sheet shows the warning
banner and each running row keeps its last percentage. Coming back from a reload
is one GET on mount that shows a single toast when it finds work still running.
Album downloads now go through one POST with the whole group, and every item is
published to the row store so the ring shows the same state from a result row,
the album sheet and the Descargas sheet. Only one poll is in flight at a time:
the timer, a cancel/retry and an enqueue share it, and a second caller asks for
one more pass when it ends, so an old response cannot roll the state back. With
no network, no work and no open sheet the retries stop after two 15 s caps; the
next online/visible event or user action starts them again.

The album sheet, the sheet styles and the offline banner ship in the lazy
`AlbumSheets-*` chunk. The mirror, its text helpers, the pill and the row
publishing no longer load with the shell: the shell only imports a tiny
`queueBoot.js`, which probes `/api/downloads` once after the first paint and
loads the mirror only if the payload still has queued or running work (the first
download loads it the same way). The mirror and its verdicts sit in a
`queueStore-*` chunk and the pill and its styles in a small `QueuePill-*` pair, so
the boot script is 236,576 B instead of the 245,696 B the first version of this
feature reached — 9,120 B less, and about 2 KB below the 238,625 B it had before
the feature. Nothing extra is fetched on a cold start beyond the one reattach
GET: with nothing pending it starts no repeating timer.

| Bundle | Full albums: Escuchar | Downloads that are not lost | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 422,157 B | 428,755 B (+6,598) | 427,200 B | 429,300 B |
| CSS | 115,872 B | 116,235 B (+363) | 116,400 B | 116,750 B |

Both limits are again the measured size plus 500 B, rounded up to 50.

#### Preact instead of react-dom (2026-11-20)

The code still uses the React API, but the build packages `preact/compat`:
Vite aliases `react`, `react-dom`, `react-dom/client`, `react-dom/server` and
the JSX runtime to Preact, and Vitest runs through the same aliases.
`react-dom` alone was about 130 KB, a third of what the phone parses on every
start. One behaviour changes in the source: Preact sets `inert` as a DOM
property, so the old `inert=""` meant false and every use is now a boolean.

| Bundle | react-dom | Preact | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 458,450 B (gzip 165,581 B) | 331,366 B (gzip 128,410 B) | 449,700 B | 345,000 B |

The limit drops with the bundle so the saving cannot erode unnoticed. On the
emulator the warm start shows no difference (its WebView runs JavaScript on a
fast x86 core); the Pixel is where the 127 KB less to parse should show.

#### One icon system (2026-11-24)

Three renderers drew the same glyphs differently: `Ico` (hand-drawn strokes,
24 px grid), `NavIcon` (hand-drawn strokes, the shell's four tabs) and `Icon`
(inline Phosphor paths, 256 grid, already split per lazy chunk). All three are
now the one `Icon` component (`shared/icons.jsx`), regular weight at rest and
fill when active, selected or playing, in four sizes from tokens
(`--icon-sm/md/lg/xl`, 16/20/24/32). `GenreMap.jsx` drew a fourth, local one
(the search, zoom and card buttons of the genre map) that is now the same
component. Phosphor paths are bigger than the stroke paths they replace, and
every chunk still inlines only the weights it uses, so the per-view
`icons.jsx` modules (`discover/`, `listen/`, `download/`, `settings/`) and the
shared `viewIcons.js` (icons two or more lazy views need, so Vite gives them
one shared chunk instead of duplicating the paths) did not change shape, only
their source:

| Bundle | Three renderers | One icon system | Old limit | New limit |
| --- | --- | --- | --- | --- |
| JavaScript | 398,405 B | 408,485 B (+10,080) | 400,000 B | 420,750 B |
| CSS | 128,554 B | 128,554 B (+0) | 131,000 B | 131,000 B |

CSS does not move: icons never were stylesheet weight. The entry chunk grew
141,238 B → 147,307 B (+6,069 B), the Phosphor paths the shell always needed
(the four tabs, the mini-player, the video host) now carrying what `Ico` and
`NavIcon` drew by hand. The limit is the measured size plus about 3%,
rounded up: `421000 * ~1.03` gives headroom for the glyphs a later screen
still needs to migrate off a view-local renderer, without inviting a second
icon source back in. `shared/icons.test.jsx` fails the build if a raw `<svg>`
with a path turns up outside the icon modules and the Disco logo, if `Ico` or
`NavIcon` are imported again, or if a path written by hand in an icon module
stops matching `@phosphor-icons/core` byte for byte.

### Windows installer: 22,707,225 B

Installed, the app takes about 52 MB:

| Part | Installed size |
| --- | --- |
| `backend/` (PyInstaller one-folder sidecar) | 35.4 MB: `spitifo-backend.exe` 12.4 MB (the PYZ with yt-dlp and the app) and `_internal/` 23.0 MB (python312.dll 6.9 MB, libcrypto 5.2 MB, sqlite3 1.6 MB, ucrtbase 1.4 MB, base_library.zip 1.3 MB, unicodedata 1.1 MB, libssl 0.8 MB, watchfiles 0.6 MB, …) |
| `ffmpeg/` (audio-only ffmpeg and ffprobe) | 8.3 MB |
| `spitifo.exe` (Tauri shell) | 5.8 MB |
| `qjs/` (QuickJS-ng) | 2.2 MB |
| `frontend/` | 0.45 MB |

Found while measuring: **upgrading over 0.2.0 leaves the old files behind.**
The install folder still held the shared-library ffmpeg of 0.2.0 (avcodec,
avfilter, avformat and four more DLLs, 157 MB) and the previous frontend's
script and stylesheet next to the new ones. The installer copies its files but
never removes the ones a release dropped.

### Android APK: 29,451,010 B

Compressed sizes inside the APK:

| Part | In the APK |
| --- | --- |
| Python packages (`requirements-common.imy`: yt-dlp, Starlette, uvicorn, httpx, …) | 7.5 MB (stored) |
| Python standard library (`stdlib-*.imy`) | 5.8 MB (stored) |
| `classes.dex` (Kotlin, Chaquopy's Java side; `isMinifyEnabled = false`) | 5.6 MB (stored) |
| libpython3.12 | 1.8 MB |
| ffmpeg and ffprobe | 1.7 + 1.6 MB |
| Chaquopy bootstrap and native modules | 1.6 MB |
| OpenSSL (libcrypto, libssl) | 1.7 MB |
| QuickJS-ng | 1.1 MB |
| SQLite | 0.5 MB |
| Frontend | 0.2 MB |

## Streaming and downloads (2026-11-20)

Playing a search result without downloading it goes through `/api/stream`,
which resolves the format URL with a fast yt-dlp path (`backend/app/stream.py`:
the `visionos` client, no video page, no `next` call, visitor data fetched once
at start, `process=False` and our own audio pick) and proxies the bytes in
1 MiB ranges. Any failure falls back to the full extraction.

| Measure (PC, server) | Before | Now |
| --- | --- | --- |
| Tap to first audio bytes, not prepared | 2.9 s (full extraction) | median 0.22 s, p90 0.53 s (20 songs) |
| First play right after start | 0.87 s | 0.52 s (yt-dlp and the proxy client warmed 4 s after start) |
| Seek to the middle | — | median 0.06 s |
| Four m4a downloads, one after another | 18.8 s | 9.2 s (audio downloads take the fast path's raw info) |

On the Pixel_3a emulator (ARM code translated on x86, so far slower than a
phone) a prepared result starts in about 1 s from the tap. The first two full
search results and the next queued stream are prepared ahead.

### Track changes and the first play (2026-12-11, T77)

Measured with `scripts/perf/stream_bench.py`, which drives the real
`player/engine.js` and `streamPrefetch.js` in headless Chromium against the
backend of a checkout, with the same warm-up the app gets (the first
`/api/library`). Every round takes 8 songs nobody asked for before; times go
from the call to the audio element's `playing` (`seeked` for the bar). PC on
home fiber, yt-dlp 2026.12.06 on both sides, medians of 3-4 rounds; `main` is
9953e6f.

| Measure | main | Now | |
| --- | --- | --- | --- |
| Previous (back to the song that just played) | 34 ms | 1.8 ms | ×19 |
| Tap another song of the queue (6th) | 473 ms (first round 1,228 ms) | 12 ms | ×39 (×96 first round) |
| Next | 1.1 ms | 1.1 ms | already a swap |
| Cold play, first of the session | 467 ms | 244 ms | ×1.9 |
| Cold play, median | 245 ms | 245 ms | network-bound |
| Move the bar | 6-10 ms | 10 ms | already buffered |
| Stream URL resolve (backend log) | median 234 ms, up to 1.2 s | median 186 ms, max 311 ms | |

What changed:

- **A third `<audio>` keeps the song that just played** (`engine.js`,
  `back`): "previous" is a swap like "next", with no request.
- **The queue is prepared further ahead** (`streamPrefetch.js`): after 4 s on
  the same song, up to the 5 next streams, one new one per song.
- **The backend keeps the bytes it serves** (`stream.py`, `Bytes`, 48 MiB LRU
  by video and quality): replays, "previous" and seeks inside a song already
  heard never leave the machine, and a prepared song keeps its first 256 KiB,
  so tapping it starts from memory while the rest is fetched.
- **Every YoutubeDL shares one TLS context** (`ytdlp_tls.py`): loading the
  certificates cost ~230 ms of CPU per instance, and the play plus the two
  prepares built three at once (~1.5 s each).
- **The pool is filled and warmed after start** (3 instances, one real
  extraction of a fixed public video): the first play no longer pays
  ~450 ms of one-off CPU (modules, regexes).
- **One visit to YouTube's home for `visitor_data`**, even with several plays
  at once (it was one per request, ~800 ms each).
- **An age-restricted or private video no longer throws away** the
  `visitor_data` and the pool for everyone else.
- **googlevideo sometimes denies the second MiB** of a URL that served the
  first (403): the proxy renews the URL and goes on in the same response,
  instead of cutting it and making the `<audio>` ask again.
- **`requests` is a dependency now**: only with it does yt-dlp keep its
  connection to YouTube open (~220 → ~130 ms per resolve, measured alone).

A cold play is still bound by one round trip to YouTube for the stream URL
plus one to googlevideo: around 200 ms on the PC is the floor without
predicting the tap.

**Pointer intent on search results** (`resultPlayback.js`, `pointerIntent`):
a result row prepares its stream on `pointerdown` (the button goes down
~100 ms before the click; a finger waits 40 ms and nothing happens if it
turns into a scroll) and when the mouse rests 150 ms on it.
The bench's `tap` and `hover` cases play a lone search result nobody prepared,
counted from the click, with the pointer down 100 ms or the mouse resting
400 ms before it. Same evening, slower network than the table above (a cold
play took ~400-500 ms), 4 rounds each, `main` 8d4d74c run with `--no-intent`:

| Measure | main | Now | |
| --- | --- | --- | --- |
| Tap a search result | 450 ms | 270 ms | ×1.7 |
| Click it after resting the mouse on it | 429 ms | 102 ms | ×4.2 |

**Third round: lighter `visitor_data`, longer-lived connections.** Same bench,
`main` e5a8a99 against this branch, run alternately on the same evening (two
runs of 3 rounds each side, medians of the 6 rounds):

| Measure | main | Now | |
| --- | --- | --- | --- |
| Cold play | 388 ms | 252 ms | ×1.5 |
| Tap a search result | 178 ms | 83 ms | ×2.1 |
| Previous, tap in the queue, next, seek | 1-14 ms | 1-14 ms | unchanged |

- **`visitor_data` comes from `sw.js_data`** (`stream.py`,
  `_visitor_from_sw`): a ~3 KB JSON YouTube's web asks for its service
  worker, ~85 ms, instead of the ~1 MB home page (230-400 ms on the PC,
  seconds on 4G). The home stays as the fallback if it fails or changes shape.
- **Idle connections to googlevideo live 120 s** instead of httpx's 5 s
  (`KEEPALIVE_S`). The songs of one area land on a handful of servers (4 for
  9 songs in one test), so a new song usually finds its TLS connection open:
  first byte 16-33 ms instead of 25-95 ms.
- **The warm-up leaves one of those connections open**: after the warm
  extraction it asks googlevideo for one byte of that video.

The first play right after start (`--warm-s 1`, the warm-up not done yet)
went 1,039 → 901 ms in one run each: it still pays a cold extraction, and
the warm-up waits 4 s on purpose so it does not compete with start-up.

### Visible rows prepare their stream (2026-12-12, T87)

A phone has no hover, so a tap on a streamed song that nobody prepared paid
the full resolve (~150-250 ms on this PC). Now the first visible rows of a
playlist, album or artist page prepare their stream when they enter the
screen (`useVisibleStream` in `listen/rows.jsx`, one shared
IntersectionObserver for every row, one prepare per frame), on top of what
Buscar already did (its first two results and the pointer intent). Every
speculative prepare from a row goes through one gate: at most 2 in flight
and 60 starts per minute for the whole session, and nothing at all on
mobile data or with Save-Data on (`navigator.connection`). What the gate
turns away is not marked, so the tap or the pointer intent can still
prepare it. Measured with `stream_bench.py --rounds 3 --requests`, medians
of 3 rounds, same evening and conditions as the tables above; the new
`visible` case shows a row on screen with no hover or touch, waits 1.2 s
and taps it. Before, that tap is the cold play of the same song:

| Measure | Before | After | |
| --- | --- | --- | --- |
| Tap a visible row, no hover (bench `visible` vs cold) | 248.7 ms | 11.7 ms | ×21 |
| Tap a search result (bench `tap`, 100 ms pointer lead) | 152.6 ms | 132.3 ms | same within network variance |
| Cold play, first of the session | 248.7 ms | 242.6 ms | unchanged (network-bound) |
| Click after resting the mouse (bench `hover`) | 12.5 ms | 10.9 ms | already prepared |

Backend resolves in the after run: 32, median 125 ms (before: 29, median
156 ms). Size: total JS 581,922 → 583,097 B (+1,175 B) over the 582,000 B
budget by 1,097 B, reported here as decided for this task;
`scripts/perf/budgets.json` does not move. The growth is the gate, the
observer and the row hooks in `listen/rows.jsx`, partly offset by shared
row pieces (`Grip`, `RemoveBtn`, `RowTxt`, `ArtBox`, `RowImg`) factored
out of `SongRow`/`QueueRow`/`Thumb` and a deduplicated provenance text in
`ResultRow`. Entry JS does not move (177,915 → 177,924 B, same file).

### On the Pixel 9 Pro (2026-12-13, T78)

The bench's page code ran inside the app's own WebView (inspectable release
APK, Wi-Fi, audio muted), against the phone's backend. Medians of 3 rounds;
the first play counts from a play call right after the UI appears, 8 starts
on 0.11.0 and 6 on main:

| Measure | 0.11.0 | main (9fb32e9) |
| --- | --- | --- |
| First play after opening the app | 1,452 ms | 1,059 ms |
| Tap another song of the queue (6th) | 578 ms | 77 ms |
| Previous | 25 ms | 11 ms |
| Next | 7 ms | 7 ms |
| Move the bar | 34 ms | 35 ms |
| Cold play | 529 ms | 378 ms |
| Tap a visible row | 552 ms (cold) | 67 ms |
| Tap a search result (100 ms pointer lead) | 586 ms | 307 ms |

**Bad `visitor_data`** (#296): some of the values YouTube hands out resolve
formats, but googlevideo answers 403 to their URLs, at once or past the first
MiB, and it stays that way (4 of 24 fresh ones on the PC). One of them broke
streaming until the app restarted: 0 of 36 songs whole on one start. A 403 on
a URL that has not expired now replaces the visitor: 100 of 100 songs whole
over 20 starts, one bad visitor replaced on the way.

**Direct player request** (#300): `stream_direct.py` sends the fast path's
one request without yt-dlp and reads only the audio formats. Same phone, same
bench, same songs:

| Measure | main (9fb32e9) | #300 |
| --- | --- | --- |
| First play after opening the app | 1,059 ms (6 starts) | 449 ms (12 starts) |
| Cold play | 378 ms (3 rounds) | about 280 ms (4 rounds) |

The first play only gains once the app has saved the client data
(`stream-client.json`), some seconds into the first session after installing.
12 earlier starts, closed after a few seconds each, stayed at 999 ms. Plays
of bytes already on the phone (queue jump, visible row) stay at 60-75 ms.
On the PC the request takes 115 ms instead of 218 ms, and it picked the same
audio as yt-dlp in 132 of 132 cases (44 songs, 3 qualities).

## Android battery and background cost (2026-11-25)

Reproduced from the code, not from a device profile: no Pixel or
`dumpsys batterystats`/Battery Historian session was available in this round
either, so the numbers below are architectural estimates, not measurements.
Treat every ✅-shaped claim in this section the same way the budgets table
above treats a Pixel-only row: good reasoning, unverified on the target
hardware.

**What changed this round** (screen off while a track plays, no pause of the
WebView itself — the `<audio>` element lives there and must keep playing):

- The playback and download wake locks (`PlaybackService.kt`,
  `DownloadService.kt`) now take an explicit 10-minute timeout instead of
  holding the CPU awake indefinitely, and renew themselves well inside that
  window (`refresh()` for playback, a repeating self-renew for downloads). A
  future code path that sets "playing" without a matching "stopped" self-heals
  in minutes instead of draining the battery for the rest of the session.
- `MainActivity` now mirrors the real screen state (`ACTION_SCREEN_OFF`/`_ON`,
  which `document.visibilityState` cannot see on its own — it only reflects
  this Activity being covered) to the page as a `spitifo-screen` event
  (`frontend/src/shared/screenState.js`). The page uses it to: fall the
  download poller back from its 1 Hz "someone is watching the ring" cadence to
  the same 10 s cadence it already uses when the sheet is closed
  (`download/queueStore.js`), and pause the CSS "infinite" animations that are
  tied to active playback — the equaliser bars, the Mezcla record's highlight
  and the header logo's spin (`listen.css`, `home.css`, `nav.css`) — the same
  way they already pause when scrolled out of view.
- None of this pauses the WebView, the renderer, or the embedded CPython
  interpreter: by design (see below), only the page's own timers, rAF loops
  and pollers back off.

**What is still an open cost, unmeasured.** Audio playback stays architecturally
tied to a full WebView (Chromium renderer, JS heap, DOM) plus an embedded
CPython interpreter (Chaquopy) that boots once and stays resident for the
whole process lifetime. Even with every timer above stopped, that renderer and
interpreter remain scheduled and held in memory by the same partial wake lock
that legitimately keeps audio alive — a materially heavier baseline than a
native decoder, independent of any one bug. Getting an actual number needs a
real low/mid Android device and a `dumpsys batterystats` (or Battery Historian)
pass across a one-hour screen-off local-file session, compared against the
same session on Spotify; that pass has not happened in this repository yet.

**What a native player service would change, and what it would cost.** Moving
decode off the WebView — a native `MediaPlayer`/`ExoPlayer` fed the resolved
stream URL, running in its own service — would let the WebView itself be
fully paused (`onPause()`/`onResume()`) whenever the Activity is backgrounded,
including screen-off, because the renderer would no longer be the thing
producing sound. It would also remove CPython from the screen-off hot path
entirely for local playback. That is not a small fix: it means a second
playback implementation (queue, seek, crossfade/gapless if any, format
negotiation) that has to stay in sync with the web engine (`player/engine.js`)
instead of being the same code, a new native/JS bridge for every transport
action the UI already dispatches as DOM events, and ongoing maintenance of two
playback paths instead of one. Worth doing if the measurement above shows a
real gap against the 3-5 %/h baseline; out of scope for this round, which only
cuts what the current architecture allows.

## How to measure

Everything below lives in `scripts/perf/`. Measure the **release** builds:
download the release's installer and APK (`gh release download vX.Y.Z`), or
build them as `release.yml` does. Close everything else first.

### Sizes

```bash
node scripts/perf/check_size.mjs bundle frontend/dist
node scripts/perf/check_size.mjs installer spitifo-X.Y.Z-windows-setup.exe
node scripts/perf/check_size.mjs apk spitifo-X.Y.Z-android.apk
```

The same commands run in CI: the bundle check in the `frontend` job of
`test.yml` (every pull request), the installer and APK checks in the `windows`
and `android` jobs of `release.yml`. Each one prints a table to the job summary
and fails the job when a size is over its limit in `scripts/perf/budgets.json`.
`bundle` prints four rows: all `.js`, all `.css`, and the entry chunk's JS and
CSS, read from the `<script src>`, `<link rel="modulepreload">` and
`<link rel="stylesheet">` tags of `frontend/dist/index.html`.

### A library to measure with

The speed budgets are defined on a library of 300 tracks:

```bash
python scripts/perf/seed_library.py <library folder> --count 300
python scripts/perf/seed_library.py <library folder> --remove
```

It writes 300 copies of a 3-second MP3 into `Perf Artist NN` folders and
`--remove` deletes exactly those folders. `--thumbs [N]` adds a cover next to
the first N tracks, `--small-thumbs` the ~100 px `.s.jpg` beside each, and
`--verdicts` the stored verdict of every track (a shard under `.spitifo/`, so
`/api/library` carries `verdict`, `meta_src`, `file_src` and `real` on each row:
the worst case for the payload; `--remove` deletes it too). The 3,000-track runs
of the verdict work used
`--count 3000 --folders 300 --thumbs 3000 --small-thumbs --verdicts`. The
2026-11-24 cold-start-with-a-real-library numbers used `--count 2000 --folders
100` and `--count 20000 --folders 500` ("Cold start with a real library"
above). On the PC the library folder is
`%USERPROFILE%\Music\Spitifo`; on the phone, push the folders to
`/sdcard/Music/Spitifo/` with `adb push`.

### Backend start-up (PC)

```bash
python scripts/perf/backend_start.py --exe "$LOCALAPPDATA/Spitifo/backend/spitifo-backend.exe" \
    --library <folder> --data-dir <empty folder> --runs 7
```

It starts the installed sidecar exactly as the shell does and prints, per run
and as medians, the time to `SPITIFO_READY`, the first `GET /` and the first
and second `GET /api/library`. Leave out `--data-dir` to use the real settings
(and so the user's real storage, Drive included). `--python
.venv/Scripts/python.exe` runs the checkout instead of the installed app. For
the import breakdown:

```bash
python -X importtime -c "import backend.app.main" 2> importtime.txt
```

(with `SPITIFO_DATA_DIR` and `SPITIFO_LIBRARY` set; the frozen sidecar ignores
`PYTHONPROFILEIMPORTTIME`, so this runs from the venv).

### UI on the PC

```bash
SPITIFO_DATA_DIR=<empty folder> node scripts/perf/ui.mjs --launch "$LOCALAPPDATA/Spitifo/spitifo.exe" --runs 8
```

`ui.mjs` launches the installed app with WebView2's DevTools port open
(`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`),
attaches to the page and reports, in this order:

- **startup**: launch to the app's navigation, first contentful paint, when
  `/api/library` answered, and launch to usable: `/api/library` answered **and**
  the first content of the mode the app opened on (Inicio) is rendered. When
  that content was already there at attach time the value is a lower bound
  (`usableBasis: "lower-bound"`: the latest of the library response, the mode's
  JS chunk and the first paint); otherwise it is observed. It also lists the
  mode bar in use (`leftnav` or `tabbar`) and the viewport;
- **discoverOnStartup**: whether `genre-map.json`, `/api/discover` or the
  Discover JS chunk were requested before the first visit to Descubrir (taken
  4 s after start-up, once the idle preload has had its chance). Neither the
  map nor the API should be. The chunk is preloaded when the app idles, from
  any mode (it is the one chunk with a canvas to draw, so its first visit is
  where milliseconds show); `genre-map.json` is not, and is requested in the
  same gesture that opens Descubrir, in parallel with the chunk when it was not
  preloaded. The reading is taken on the opening mode, because Buscar asks
  `/api/discover` for its own genre tiles. The `afterRun` part shows what the
  visits requested afterwards;
- **tapFeedback**: `pointerdown` on the mode bar's "Tu biblioteca" to the end
  of the next frame, with the press held so `:active` is read at that frame
  (`activeShown`, e.g. `3/3`; emulated touch never sets it, so check it on the
  phone);
- **modeSwitch**: a click on each button of the mode bar. `firstVisit` is the
  first, cold visit to Descubrir (straight from Buscar) and to Tu biblioteca;
  `toLibrary`, `toDiscover` and `toSearch` are `--runs` warm cycles
  Buscar → Tu biblioteca → Descubrir → Buscar. Per switch: `frame` (click to
  the end of the first frame), `shown` (the new screen is visible and its mode
  button is current, plus a frame: the View Transition has swapped the
  screens), `content` (the mode's own content painted: Tu biblioteca's
  search box and feed, Descubrir's genre tiles) and the longest frame while the
  switch settles;
- **libraryScroll**: opens "Explorar la biblioteca" from Inicio (the virtual list), flings
  three times down and up it, then closes it with "Volver". Frame rate, median
  and 95th percentile frame interval, share of frames over 1.5 refreshes,
  longest frame, and how far the page scrolled (`maxScrollPx`, a check that the
  fling moved). When the library scrolls less than one screen (13 tracks on
  Drive scroll 298 px in an 800 px window) there is not enough list to fling:
  the section is then `{ "skipped": "library scrolls less than one screen (N
  rows, P px)" }` instead of a warning;
- **discover**: `cold` is the click on Descubrir to its genre tiles on the
  first visit (`tilesMs`), including the JS chunk (`chunkPreloaded`) and
  `genre-map.json`: its fetch, transfer size, body read and JSON parse
  (`jsonMs`), and the time from the response to the tiles
  (`responseToTilesMs`). `warm` is the same click on later visits. `tiles` says
  which tiles were timed: `own`, the user's genres, or `starter`, the
  well-known ones the app offers after waiting up to 2.5 s for the user's
  (`PATIENCE_MS` in `discover/Home.jsx`). With `starter` the tiles' times are
  mostly that wait, so read `shownMs` instead; a seeded library always gives
  `starter`, because its artists do not exist. Then `mapOpen` (a tap on the map
  card to the map's first drawn frame), `pan` (2 s of mouse drags in circles,
  or touch drags with `--touch`) and `zoom` (wheel, 1 s in and 1 s out) with
  the frame rate, the longest frame and the number of map redraws.

Everything is taken inside the page. The map's first draw is noticed by
watching the full-canvas `fillRect(0, 0, …)` (or `clearRect`) on the canvases
inside `.gmap__view` (the one such call each redraw makes), and `genre-map.json`'s parse by wrapping `Response.json()`; those
read-only wrappers are all `ui.mjs` injects, and the frontend carries no
measuring hook. A missing control stops the run with `ui.mjs: missing selector:
…` (or `timed out after … waiting for …`), and the section being measured is
printed on stderr as it starts; a gesture that did not move the page or the map
is listed in `warnings` and the exit code is 2.

Run it three times and keep the medians. The timings start at the input
event's timestamp inside the page, so they leave out the operating system's
input latency and the display's scan-out (up to one more refresh); compare
them with each other, not with a camera.

Setting `SPITIFO_DATA_DIR` to an empty folder makes the app use the local
library with default settings without touching the user's own; leave it out to
measure the real setup.

To try the script without the installed app, against the checkout in any
Chromium (headless Edge or Chrome, `chrome.exe` takes the same flags; their
numbers are not the app's):

```bash
(cd frontend && npm run build)
SPITIFO_DATA_DIR=<empty folder> SPITIFO_LIBRARY=<seeded folder> \
    .venv/Scripts/python.exe -m uvicorn backend.app.main:app --port 8010
msedge --headless=new --remote-debugging-port=9333 --window-size=1280,800 \
    --user-data-dir=<temp folder> http://127.0.0.1:8010/
node scripts/perf/ui.mjs --endpoint http://127.0.0.1:9333 --runs 3 --reload
```

`--reload` loads the app's root URL again with the HTTP cache off, so the
start-up is observed and the chunks and `genre-map.json` are really fetched
(the app keeps the current mode in the URL, and a page left on Descubrir would
make the "cold" visit warm). With a narrow `--window-size` the same command
measures the tab bar; add `--touch` for touch drags (the
library fling then falls back to the mouse wheel's gesture, which a desktop
Chromium scrolls).

Add `--profile mid-range` to the same command to emulate the brief's target
phone instead of this PC: 4x CPU throttle, Lighthouse's "Slow 4G" network
conditions, and a 412x915 viewport at 2.625 DPR with touch, all applied
through CDP right after attaching (`--cpu-throttle` picks 4-6x; the env var
`SPITIFO_PERF_PROFILE`/`SPITIFO_PERF_CPU_THROTTLE` works the same way for
`--launch`/`--adb` runs). The printed result always has a `profile` field
naming what ran. See "Mid-range Android profile" above for the first
measurement and its caveats.

### UI and start-up on the Pixel

The release WebView cannot be inspected, so build the release APK with one
extra property (same code, same signing, only `WebView.setWebContentsDebuggingEnabled`
switched on):

```bash
cd android && ./gradlew assembleRelease -Pspitifo.inspectable=true
adb install -r app/build/outputs/apk/release/app-release.apk
```

Then, with the screen unlocked and the library seeded:

```bash
node scripts/perf/ui.mjs --adb "$LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe" --runs 8
```

`--adb` force-stops and starts `dev.spitifo`, reads the launch time from
logcat (`ActivityTaskManager`'s `START` line, on the same clock as the page's
`performance.timeOrigin`), forwards `webview_devtools_remote_<pid>` to port
9333 and sends touch input. The mode bar is the tab bar and "Para ti" is the bottom
sheet there; the map is panned with touch drags, but the zoom is the mouse wheel
(there is no pinch), so `warnings` may report that it did not register. Keep the phone unlocked and untouched while it
runs: a WebView whose Activity is not in front stops producing frames and the
run hangs. In Git Bash, set `MSYS_NO_PATHCONV=1` before any `adb` command that
names a path on the phone, or Bash rewrites `/sdcard/...` into a Windows path.

For the backend's own steps, start the app with logcat cleared and read the
`Spitifo` and `python.stderr` lines (`setup=… ms`, `backend imported in`,
`backend ready on port`, the access log of `GET /api/library`):

```bash
adb shell am force-stop dev.spitifo && adb logcat -c
adb shell am start -W -n dev.spitifo/.MainActivity
adb logcat -d -v epoch | grep -E "START u0|Spitifo|python.stderr"
```

To measure the local library when the phone uses Drive, switch the storage to
local from Settings (or `POST /api/storage/use {"provider": "local"}` from the
page) and back to Google Drive afterwards; Drive stays connected, so switching
back needs no sign-in.

Reinstall the published APK afterwards so the phone is not left with an
inspectable build.
