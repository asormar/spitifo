# Spitifo privacy policy

Last updated: 2026-12-22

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

## Bringing your music from another app

You can bring your likes, your own playlists, your saved albums and the artists
you follow from Spotify, YouTube Music, Apple Music and other apps. Spitifo
never connects to those services and never asks for your password there: it
only reads the file you downloaded yourself from the service's official
website (for example Spotify's "Download your data" or Google Takeout).

- **The file stays on your device.** Spitifo reads it in a temporary folder on
  your device and deletes it as soon as it has been read. It is not uploaded
  anywhere and Spitifo does not keep a copy.
- **Only what you choose is kept:** the title, artist, album and length of each
  song, the names of your playlists and albums and the names of the artists you
  follow. These join your library like any song you save in Spitifo, so they
  sync to your connected cloud account the same way. The artists you follow are
  kept only on this device.
- **Your listening history is never imported**, even when the downloaded file
  contains it, nor anything else in the file (account details, payments,
  searches, devices).
- **A record of each import** (date, service and how many songs, playlists,
  albums and artists it brought) is kept on this device so you can delete that
  import later. Deleting it removes what it brought, except what you added to
  another playlist or changed afterwards.
- **To complete the details and covers**, Spitifo sends the artist and title
  of each imported song to ListenBrainz and, when it is not found there, to
  iTunes Search, without any account. Saved albums are looked up on iTunes by
  artist and title. For songs that came from
  YouTube Music, it asks YouTube's public oEmbed service for the video title.
  To find something to play, it searches YouTube as it does when you play a
  search result.

## Services the app contacts

To do what you ask, the app contacts these services directly from your device,
and they receive what the request needs (your search, a song or artist name, or
a track to download) and, like any website, your IP address:

- **Search, previews and downloads:** iTunes Search, YouTube, Internet Archive,
  Wikimedia Commons and, only with your own key, Jamendo.
- **Imported music:** ListenBrainz, iTunes Search, the Cover Art Archive
  (covers) and YouTube oEmbed, only to complete what you imported (artist and
  title).
- **Lyrics:** LRCLIB (title, artist, album and length of the song).
- **Genres, similar artists and the lists made for you:** MusicBrainz and
  ListenBrainz (artist names or their public identifiers, and genre names),
  iTunes (new releases of those artists) and the Cover Art Archive (covers).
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
