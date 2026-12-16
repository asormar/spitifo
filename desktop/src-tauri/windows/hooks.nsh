; NSIS installer hooks, wired in through bundle.windows.nsis.installerHooks.
;
; Installing over an older release only overwrites files: anything the old
; release shipped and the new one dropped stays behind (0.2.0's shared-library
; ffmpeg DLLs, 157 MB, and the previous build's hashed frontend assets). Tauri's
; template never purges resource folders, and an upgrade run by the updater
; (/UPDATE), in passive mode or silently skips the old uninstaller altogether;
; even when it runs, it deletes only the files its own release knew about. So
; the program's own resource folders are wiped here, before the new ones are
; copied.
;
; The install folder also holds the user's data (tokens\, cache\, yt-dlp\,
; storage.json, device_id), which must survive an upgrade: only the four
; resource folders below are touched, never $INSTDIR itself.
;
; Uninstalling is the opposite case. Tauri's template leaves that same folder
; behind (its RMDir "$INSTDIR" has no /r, and its "Delete the application data"
; checkbox only knows %APPDATA%\dev.spitifo.desktop and
; %LOCALAPPDATA%\dev.spitifo.desktop, never the backend's own
; %LOCALAPPDATA%\Spitifo), so settings, the audio cache and the encrypted
; Google Drive session stayed on disk. NSIS_HOOK_POSTUNINSTALL below removes
; them. It never touches music: the library lives in the user's Music\Spitifo
; (SPITIFO_LIBRARY, set by the shell), and nothing here is recursive over
; $INSTDIR. The data folder is cleaned from a whitelist of the names the
; backend writes, and removed only if that leaves it empty.

!macro SPITIFO_REMOVE_RESOURCE_DIR dir
  ClearErrors
  RMDir /r "$INSTDIR\${dir}"
  ; The backend sidecar dies with the app, but not instantly: retry once
  ; before letting File overwrite whatever is still locked. No /REBOOTOK: it
  ; would schedule the paths for deletion and take the new files with them.
  ${If} ${Errors}
    Sleep 1500
    RMDir /r "$INSTDIR\${dir}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Only clean a folder that already holds this app: an empty $INSTDIR would
  ; turn "$INSTDIR\backend" into "\backend" on the current drive, and a fresh
  ; install into a folder that happens to contain a "backend" must not lose it.
  ${If} $INSTDIR != ""
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ; The template runs this check right after the hook; the app and its
    ; sidecar hold files open in these folders, so close them first.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    !insertmacro SPITIFO_REMOVE_RESOURCE_DIR "backend"
    !insertmacro SPITIFO_REMOVE_RESOURCE_DIR "ffmpeg"
    !insertmacro SPITIFO_REMOVE_RESOURCE_DIR "frontend"
    !insertmacro SPITIFO_REMOVE_RESOURCE_DIR "qjs"
  ${EndIf}
!macroend

; The data folder of the backend (backend/app/cloud/tokens.py default_data_dir
; on Windows). It is also the default $INSTDIR, but a different install folder
; may have been chosen, so it is spelled out and not derived from $INSTDIR.
!define SPITIFO_DATA_DIR "$LOCALAPPDATA\Spitifo"

!macro SPITIFO_WIPE_DIR path
  ClearErrors
  RMDir /r "${path}"
  ; The backend dies with the app, but not instantly: retry once.
  ${If} ${Errors}
    Sleep 1500
    RMDir /r "${path}"
  ${EndIf}
!macroend

; Deletes what the app wrote, by name. Anything else found in the folder (a
; file the user dropped there, a future file this list does not know) stays,
; and so does the folder. Keep the list in step with the backend: the test
; tests/test_nsis_uninstall_hook.py reads both.
!macro SPITIFO_WIPE_DATA
  ${If} "$LOCALAPPDATA" != ""
    !insertmacro SPITIFO_WIPE_DIR "${SPITIFO_DATA_DIR}\tokens"
    !insertmacro SPITIFO_WIPE_DIR "${SPITIFO_DATA_DIR}\cache"
    !insertmacro SPITIFO_WIPE_DIR "${SPITIFO_DATA_DIR}\snapshots"
    !insertmacro SPITIFO_WIPE_DIR "${SPITIFO_DATA_DIR}\yt-dlp"
    !insertmacro SPITIFO_WIPE_DIR "${SPITIFO_DATA_DIR}\youtube"
    Delete "${SPITIFO_DATA_DIR}\storage.json"
    Delete "${SPITIFO_DATA_DIR}\device_id"
    Delete "${SPITIFO_DATA_DIR}\port"
    Delete "${SPITIFO_DATA_DIR}\port.tmp"
    Delete "${SPITIFO_DATA_DIR}\downloads-queue.json"
    Delete "${SPITIFO_DATA_DIR}\stream-client.json"
    Delete "${SPITIFO_DATA_DIR}\oauth_clients.json"
    Delete "${SPITIFO_DATA_DIR}\library-snapshot.sqlite3*"
    Delete "${SPITIFO_DATA_DIR}\index-journal-*"
    Delete "${SPITIFO_DATA_DIR}\drive-merge-*"
    ; Half-written files of the atomic writers (.storage-*.tmp, .device-*.tmp).
    Delete "${SPITIFO_DATA_DIR}\.*.tmp"

    ; What Tauri and the WebView keep under the app identifier: the WebView2
    ; profile (EBWebView), the backend log and the (empty) roaming folder.
    SetShellVarContext current
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}"
    RMDir /r "$APPDATA\${BUNDLEID}"
    RMDir "$APPDATA\${PRODUCTNAME}"
    ; Partial downloads (backend/app/downloader.py TEMP_DIR).
    RMDir /r "$TEMP\spitifo"

    ; Install location and installer language: Tauri clears them only when its
    ; checkbox is ticked.
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; $INSTDIR and the data folder, if nothing else lives in them (RMDir without
    ; /r never removes a folder that still holds a file).
    RMDir "$INSTDIR"
    RMDir "${SPITIFO_DATA_DIR}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Only a real uninstall: never an update (/UPDATE), and never the uninstaller
  ; the installer runs in place (_?=) when the user picks "Uninstall before
  ; installing" on the reinstall page; that one is a reinstall in two steps.
  ; NSIS strips _?= from $CMDLINE, but it shows: run in place, the uninstaller
  ; stays in $INSTDIR; run on its own it first copies itself to %TEMP%, so
  ; $EXEDIR is the temp folder.
  ; And only when the user ticks Tauri's "Delete the application data" box
  ; (unticked, and in a silent uninstall, everything stays for a reinstall).
  ${If} $UpdateMode <> 1
  ${AndIf} "$EXEDIR" != "$INSTDIR"
  ${AndIf} $DeleteAppDataCheckboxState = 1
    !insertmacro SPITIFO_WIPE_DATA
  ${EndIf}
!macroend
