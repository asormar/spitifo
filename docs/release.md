# Cutting a release

`.github/workflows/release.yml` builds the Windows installer and the Android
APK, verifies the APK signature and opens a **draft** GitHub release. The
maintainer reviews the draft and publishes it.

## Required secrets

Set these once on the repository (**Settings → Secrets and variables →
Actions**, or with `gh`). None of them is public, and CI never prints them.

| Secret | Value |
| --- | --- |
| `SPITIFO_GOOGLE_CLIENT_ID` | Google **desktop** client ID (Drive sign-in on Windows/Linux) |
| `SPITIFO_GOOGLE_CLIENT_SECRET` | Google **desktop** client secret |
| `ANDROID_KEYSTORE_BASE64` | `android/spitifo-release.jks`, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore's `storePassword` |
| `ANDROID_KEY_ALIAS` | the key's alias (`spitifo` in the example below) |
| `ANDROID_KEY_PASSWORD` | the key's `keyPassword` |

The Google desktop client comes from `docs/oauth-setup.md` (step 6, "Desktop
app") and is the same one in `backend/app/cloud/oauth_clients.json`. The
keystore passwords are the ones in `android/keystore.properties`.

### Setting them from the local files

From the repository root, in PowerShell. Every value is read from the files you
already have and piped into `gh` (without `--body`, `gh secret set` reads the
value from stdin), so no secret is typed, kept in the shell history or written
to a temporary file:

```powershell
$oauth = Get-Content backend\app\cloud\oauth_clients.json -Raw | ConvertFrom-Json
$ks = Get-Content android\keystore.properties -Raw | ConvertFrom-StringData

$oauth.google.client_id     | gh secret set SPITIFO_GOOGLE_CLIENT_ID
$oauth.google.client_secret | gh secret set SPITIFO_GOOGLE_CLIENT_SECRET
$ks.storePassword           | gh secret set ANDROID_KEYSTORE_PASSWORD
$ks.keyAlias                | gh secret set ANDROID_KEY_ALIAS
$ks.keyPassword             | gh secret set ANDROID_KEY_PASSWORD
[Convert]::ToBase64String([IO.File]::ReadAllBytes("android\spitifo-release.jks")) |
    gh secret set ANDROID_KEYSTORE_BASE64

Remove-Variable oauth, ks
gh secret list
```

`gh secret list` shows the six names (never the values). Avoid
`gh secret set NAME --body "<password>"`: it leaves the password in the shell
history. PowerShell has no `<` input redirection, so `gh secret set NAME < file`
does not work there either.

## Android OAuth client

Google matches an Android client by **package name + signing certificate**, so
the registration is tied to the release key, not to the code:

- package `dev.spitifo`
- SHA-1 `F5:2E:7E:03:40:6A:4C:AE:D6:35:09:68:E1:AF:EF:E6:BE:9F:75:1F`

That Android client must exist in the same Google Cloud project as the desktop
client (`docs/oauth-setup.md`). If the release keystore is ever replaced, both
the SHA-1 above and this registration change. CI enforces the fingerprint: the
`android` job runs `apksigner verify --print-certs` and fails unless the APK's
SHA-1 matches, because Drive sign-in breaks silently otherwise.

## Cutting a release

```bash
git tag v0.1.0
git push origin v0.1.0
```

The tag drives everything: the `version` job strips the leading `v`, each build
job runs `python scripts/set_version.py <version>` (so nothing is committed from
CI), and the resulting artifacts are named `spitifo-<version>-windows-setup.exe`
and `spitifo-<version>-android.apk` — each name says what it installs, since the
README's install guide points non-technical users straight at them.

The test suite and both builds run at the same time. When all three pass, the
`release` job writes `SHA256SUMS.txt`, prepends
`docs/release-notes-header.md` to the auto-generated notes (`--notes-file`, in
place of `--generate-notes`) and creates a draft release at
`https://github.com/<owner>/<repo>/releases`. Review the notes, then
check the files and publish:

```bash
python scripts/publish_release.py 0.1.0                             # check only
python scripts/publish_release.py 0.1.0 --publish --notes notes.md  # and publish
```

It checks the checksums and the APK's version, publishes, and waits until
`releases/latest` and the landing page serve the new version.

## Dry run

Actions → **release** → **Run workflow**, enter the version (`0.1.0`). A
`workflow_dispatch` run builds both artifacts and leaves them under the run's
Artifacts; it never creates or touches a release.

## Bundled QuickJS-ng

Both apps ship QuickJS-ng (`qjs`), the small JavaScript runtime yt-dlp runs to
solve YouTube's challenges, and pass the backend its absolute path through
`SPITIFO_QJS`. The binary is downloaded at build time and **pinned by SHA-256**,
never committed: `desktop/build.ps1` (`Get-QuickJs`) verifies
`qjs-windows-x86_64.exe` and copies it to `desktop/qjs/qjs.exe`, and
`android/app/build.gradle.kts` (`downloadQuickJs`) does the same for
`qjs-linux-aarch64`, packaged as `libqjs.so`. Both builds fail on a hash
mismatch. To bump it, change the version and **both** hashes in those two files,
plus the `quickjs-<version>` suffix of the `desktop/.cache` cache key in
`.github/workflows/release.yml` (the upstream release publishes no checksums
file, so the pinned hashes are the only reference).

## Versions

`scripts/set_version.py X.Y.Z` rewrites the version in `desktop/package.json`,
`desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml` and
`desktop/src-tauri/Cargo.lock`, plus `versionName`/`versionCode` in
`android/app/build.gradle.kts` (`versionCode = major*10000 + minor*100 + patch`).
Run it before a local build if you want the local artifacts to carry the tag's
version; CI does it for you.

## Windows uninstall

`desktop/src-tauri/windows/hooks.nsh` (`NSIS_HOOK_POSTUNINSTALL`) removes what
the app wrote when the user uninstalls it and ticks Tauri's "Delete the
application data" box: `%LOCALAPPDATA%\Spitifo` (settings,
audio cache, Drive snapshots, encrypted tokens, yt-dlp), the WebView2 profile
and log under `%LOCALAPPDATA%\dev.spitifo.desktop`, the registry keys of the
install and `%TEMP%\spitifo`. Unticked, and in a silent uninstall (`/S`),
everything stays, ready for a reinstall. Tauri's own handling of that box does
not know the backend's folder; the hook reads the same box
(`$DeleteAppDataCheckboxState`).

- **Music is never touched.** The library is `Music\Spitifo`
  (`SPITIFO_LIBRARY`, set by the shell). The data folder is cleaned from a
  whitelist of names, never recursively as a whole, and a folder that still
  holds anything else is left in place. A chosen install folder is removed only
  if empty.
- **Nothing is deleted on an update.** `/UPDATE` skips it, and so does the
  uninstaller that the installer runs in place (`_?=`) for "Uninstall before
  installing".
- A new file in the backend's data folder needs its name in
  `SPITIFO_WIPE_DATA`; `tests/test_nsis_uninstall_hook.py` checks the names the
  backend declares.

To test it on a PC that holds real data, close the app, copy
`%LOCALAPPDATA%\Spitifo` and `%LOCALAPPDATA%\dev.spitifo.desktop` aside with a
hash manifest, run the new installer (`desktop\build.ps1`), uninstall from
"Add or remove programs" with the box ticked (a silent `/S` uninstall keeps the
data), check what is left, then restore the copies and compare
the hashes.

## Updating from inside the Windows app

`POST /api/update/install` (`backend/app/update_install.py`) downloads
`spitifo-<version>-windows-setup.exe` from this release, checks it against the
release's own `SHA256SUMS.txt` and starts it with `/UPDATE /P /R`: no questions,
a progress bar, and the app reopens when it ends. NSIS closes the running app
(and its backend sidecar) by itself; the sidecar's job object allows breakaway
so the installer it starts survives that. Only
`github.com/asormar/spitifo/releases/download/` (and GitHub's own asset hosts,
`release-assets.githubusercontent.com` today) is ever fetched, and a version
equal to or lower than the installed one is refused, so the asset names above
and `SHA256SUMS.txt` must stay exactly as the workflow writes them.
