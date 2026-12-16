# Spitifo privacy policy

Last updated: 2026-12-14

Spitifo is an open-source music app that runs entirely on your own device. It
has no server of its own: the maintainers never receive, store or see your
data.

## What Spitifo stores, and where

- **Your music library** is stored on your device. If you connect a cloud
  storage account (Google Drive), Spitifo also stores your tracks
  and a library index file (`index.json`) in a folder of that account named
  `Spitifo`.
- **Sign-in tokens** for a connected cloud account are stored only on your
  device, encrypted with the operating system's protection (Windows DPAPI, the
  Android Keystore).
- **Settings and an offline cache** of recently played tracks are stored only on
  your device.

Nothing is sent to the Spitifo maintainers.

## Services the app contacts

To do what you ask, the app contacts these services directly from your device,
and they receive what the request needs (your search, a song or artist name, or
a track to download) and, like any website, your IP address:

- **Search, previews and downloads:** iTunes Search, YouTube, Internet Archive,
  Wikimedia Commons and, only with your own key, Jamendo.
- **Lyrics:** LRCLIB (title, artist, album and length of the song).
- **Genres and similar artists:** MusicBrainz and ListenBrainz.
- **Updates:** GitHub, to check for new versions of Spitifo and yt-dlp.
- **Google Drive:** only if you connect it, as described below.

Each service has its own privacy policy.

## Google user data

When you connect Google Drive, Spitifo requests only the
`https://www.googleapis.com/auth/drive.file` scope. With it, Spitifo can see and
change only the files it created itself (your tracks and its index), not any
other file in your Drive.

Spitifo uses this access only to upload, list, play and delete your music
library at your request. It does not use Google user data for advertising, does
not sell it, does not transfer it to anyone, and no person reads it.

Spitifo's use and transfer of information received from Google APIs adheres to
the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## Disconnecting and deleting data

- Disconnecting a cloud account in Spitifo deletes its tokens from your device.
- You can also revoke access at any time: for Google at
  <https://myaccount.google.com/permissions>.
- Uninstalling Spitifo does not delete your music: it stays in the `Spitifo`
  folder inside your Music folder until you delete it. Files in your cloud
  folder stay in your account until you delete them.
- On Windows, the uninstaller offers to delete Spitifo's settings, cache and
  encrypted sign-in tokens from this PC. If you leave that box unticked, they
  stay in `%LOCALAPPDATA%\Spitifo` for a reinstall. To also remove Spitifo's
  access to your Google account, disconnect Google Drive before uninstalling
  or revoke it at the link above.

## Contact

Questions about this policy: open an issue at
<https://github.com/asormar/spitifo/issues>.
