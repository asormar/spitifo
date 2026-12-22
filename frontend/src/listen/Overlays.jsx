import { useEffect } from "react";
import { Icon } from "./icons.jsx";
import Sheet, { Popover } from "../shared/Sheet.jsx";
import { keyUrl, rowKey } from "../shared/api.js";
import { coverTone } from "../shared/cover.js";
import { usePc } from "../shared/viewport.js";
import { engine, queueNotice } from "../player/engine.js";
import { Cover } from "./cards.jsx";
import FileSheet from "./FileSheet.jsx";
import { albumId, artistId, rowArt } from "./library.js";
import { artistView } from "./entityLinks.js";
import { useSaved } from "./saved.js";
import { deferredDelete, removeEntry } from "./deleteSong.js";
import { songDeleteCopy } from "./deletion.js";
import { PHOTO_ITEM, songMenuGroups } from "./songMenu.js";
import { isAndroid, share } from "../shared/share.js";
import { resultOf, savedEntry, tracksFor } from "../player/savedTrack.js";
import { trackSpec } from "../download/albumText.js";
import { queueStore } from "../download/queueStore.js";
import PlaylistPicker from "./PlaylistPicker.jsx";
import { playlists, usePlaylists } from "./playlists.js";
import { downloadPlaylist } from "./playlistExport.js";
import { useListen } from "./ListenProvider.jsx";
import { useSaveTarget } from "./saveSong.js";
import ArtSheet from "./ArtSheet.jsx";
import { songTarget } from "./artLogic.js";
import { UNFOLLOW_TEXT } from "../import/unfollow.js";
import { useNav } from "../app/useNav.js";
import { pageOf, popThroughPage } from "../app/navigation.js";
import { ITEMS } from "../app/Nav.jsx";
import { closePlayer } from "../player/useDock.js";
import { MenuBody, MenuSurface } from "../download/ResultMenu.jsx";
import { LIST_ITEM, QUEUE_ITEM, REMOVE_ITEM, goToArtistWhenCurrent, pickResultAction } from "../download/resultMenuActions.js";
import { readDownloadFormat } from "../settings/downloadPrefs.js";
import { npLinks } from "../player/npLinks.js";
import { npMenuGroups } from "../download/npResultGroups.js";
import { loadAlbumChunk } from "../download/albumChunk.js";
import { loadArtistChunk } from "../download/artistChunk.js";
import "../shared/card.css";
import "./menus.css";

/* ---------------------------------------------------------------------------
   MENUS Y HOJAS DE LA BIBLIOTECA

   El menu de una cancion (hoja en telefono, popover en escritorio), el menu de
   una lista (popover) y la hoja "Añadir a una lista". Viven en la pila de
   navegacion (entradas menu, lmenu y picker, ver navigation.js): atras, Escape
   y el atras de Android los cierran, y la fila que los abrio ni se entera.
   Van en su propio chunk (pageLoader.jsx) y se adelantan con la app ociosa.

   El menu de una lista lo pinta la pagina de la lista (es la duena de renombrar
   y borrar); aqui solo se dibuja.
   ------------------------------------------------------------------------- */

/* [clave, icono, texto, tono]; la clave es lo que recibe `onPick`. El menu de
   una cancion ya no esta aqui: songMenu.js da los grupos y MenuBody los pinta. */
/* El menu de un album sigue el orden de los de cancion: Escuchar, Tu
   biblioteca, Archivo y Quitar. «Añadir a la cola» lleva todo el album. */
const ALBUM_GROUPS = [
  { label: "Escuchar", items: [QUEUE_ITEM] },
  { label: "Tu biblioteca", items: [LIST_ITEM] },
  { label: "Archivo", items: [PHOTO_ITEM] },
  { label: "Quitar", items: [{ ...REMOVE_ITEM, text: "Quitar álbum de tu biblioteca" }] },
];

const ARTIST_ITEMS = [
  ["photo", "UploadSimple", "Cambiar foto"],
];

const UNFOLLOW_ITEM = ["unfollow", "UserMinus", UNFOLLOW_TEXT];

const LIST_ITEMS = [
  ["rename", "PencilSimple", "Renombrar"],
  ["description", "Note", "Editar descripción"],
  ["cover", "Image", "Cambiar portada"],
  ["import", "FileCsv", "Importar canciones"],
  ["export", "DownloadSimple", "Exportar (M3U)"],
  ["folder", "Folder", "Mover a carpeta…"],
  ["delete", "Trash", "Borrar lista", "bad"],
];

/* Una carpeta no tiene canciones: ni portada, ni importar, ni exportar. */
const FOLDER_ITEMS = [
  ...LIST_ITEMS.slice(0, 2),
  ["delete", "Trash", "Borrar carpeta", "bad", "Sus listas se quedan en tu biblioteca"],
];

/* El WebView de Android no tiene DownloadListener: esconder la opcion es mas
   honesto que bajar un archivo que nadie va a abrir. */
export const listMenuItems = (folder) => folder
  ? FOLDER_ITEMS
  : isAndroid()
    ? LIST_ITEMS.filter(([kind]) => kind !== "export")
    : LIST_ITEMS;

/* Los menus de album, de artista y de lista son planos: un solo grupo, sin
   etiqueta, con las filas y las teclas de los menus de cancion (MenuBody). */
function FlatMenu({ items, label, onPick }) {
  const groups = [{
    items: items.map(([kind, icon, text, tone, sub]) => ({ kind, icon, text, sub, danger: tone === "bad" })),
  }];
  return <MenuBody groups={groups} title={label} onPick={onPick} icon={Icon} />;
}

/* El menu del album lo pinta su pagina, igual que el de una lista. */
export function AlbumMenu({ name, anchor, onClose, onPick, onPhoto }) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={272}>
      <MenuBody
        groups={ALBUM_GROUPS}
        title={name}
        icon={Icon}
        onPick={(kind) => (kind === "photo" ? onPhoto?.() : onPick(kind))}
      />
    </Popover>
  );
}

/* El artista solo necesita «Cambiar foto» y, si se sigue, dejar de seguirlo:
   el play va en la fila, no aquí. */
export function ArtistMenu({ name, anchor, onClose, onPhoto, onUnfollow }) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={232}>
      <FlatMenu items={onUnfollow ? [...ARTIST_ITEMS, UNFOLLOW_ITEM] : ARTIST_ITEMS} label={name}
        onPick={(kind) => (kind === "photo" ? onPhoto?.() : onUnfollow?.())} />
    </Popover>
  );
}

/* Confirmacion de borrado de un album o de una cancion. Hoja de la app (no window.confirm), con
   el dialogo etiquetado por el titulo y el foco en la accion destructiva. */
export function DeleteAlbumSheet({ copy, anchor, onClose, onConfirm }) {
  return (
    <Sheet title={copy.title} onClose={onClose} anchor={anchor} sm>
      <div className="delsh">
        <div className="sh__bar">
          <h2 className="sh__bt">{copy.title}</h2>
          <button type="button" className="cbtn cbtn--sm" aria-label="Cerrar" onClick={onClose}>
            <Icon name="X" size="md" />
          </button>
        </div>
        <p className="delsh__body">{copy.body}</p>
        {copy.facts && (
          <dl className="dfacts delsh__facts">
            {copy.facts.map((fact) => (
              <div key={fact.label}>
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="delsh__acts">
          <button type="button" className="btn btn--ghost" data-autofocus onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="btn btn--bad" onClick={onConfirm}>
            {copy.confirm}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

export function TrackMenu({ entry, anchor, point, onClose, onPick, closePlayer = false, inList = false }) {
  const pc = usePc();
  const { title, artist, album } = entry;
  /* El estado de la entrada decide que grupos salen y el formato de descarga
     viaja como dato, igual que en el menu de resultados. */
  const groups = songMenuGroups(entry, { fmt: readDownloadFormat(), closePlayer, pc, inList });
  const head = (
    <div className="mhead">
      <Cover tone={coverTone(artist, album)} label={artist} src={rowArt(entry, keyUrl, true)} target={songTarget(entry)} size={pc ? 40 : 56} />
      <span className="mhead__x">
        <span className="mhead__t">{title}</span>
        <span className="mhead__s">{pc || !album ? artist : `${artist} · ${album}`}</span>
      </span>
    </div>
  );
  return (
    <MenuSurface
      groups={groups}
      title={title}
      anchor={anchor}
      point={point}
      onPick={onPick}
      onClose={onClose}
      head={head}
      width={272}
    />
  );
}

export function ListMenu({ name, folder, anchor, point, onClose, onPick }) {
  return (
    <Popover anchor={anchor} point={point} onClose={onClose} width={folder ? 272 : 232}>
      <FlatMenu items={listMenuItems(folder)} label={name} onPick={onPick} />
    </Popover>
  );
}

/* El menu de una lista del riel (clic derecho): no mueve la pagina de debajo.
   Borrar y exportar se hacen aqui; lo demas se edita en la pagina de la lista,
   que se abre con la opcion ya elegida (`act`). */
export function RailMenu({ top }) {
  const nav = useNav();
  const { ctx } = useListen();
  const pl = usePlaylists((s) => s.list.find((p) => p.id === top.key));
  useEffect(() => {
    if (!pl) nav.back();
  }, [pl]);
  if (!pl) return null;
  const pick = (kind) => {
    if (kind === "delete") {
      /* Con su pagina siendo la de debajo, se cierra ella y todo lo que tenga
         encima (Ajustes, este menu); con otra pagina debajo, solo el menu. */
      const page = pageOf(nav.stack);
      nav.pop(popThroughPage(nav.stack, page?.type === "list" && page.id === pl.id ? page : null));
      playlists.drop(pl.id, ctx.show);
      nav.forget({ type: "list", id: pl.id });
      return;
    }
    nav.back();
    if (kind === "export") downloadPlaylist(pl.id, ctx.show);
    else nav.goTo("library", { type: "list", id: pl.id, act: kind });
  };
  return (
    <ListMenu name={pl.name} folder={pl.is_folder} anchor={top.anchor} point={top.point} onClose={nav.back} onPick={pick} />
  );
}

/* Menu ⋯ de "Ahora suena" cuando la pista es un stream que aun no se puede abrir
   como cancion de la biblioteca: los grupos de Buscar y, al final, cerrar el
   reproductor (la misma accion que la X de la pastilla). */
function NpResultMenu({ top, back, show, goTo, goToCross, replace, locationToken, entries }) {
  const nav = useNav();
  const fmt = readDownloadFormat();
  const { show: canSave, filled, toggle } = useSaveTarget({ t: top.t });
  const groups = npMenuGroups(top.t, { fmt, saved: filled, canSave });
  const pick = (kind) => {
    if (kind === "closePlayer") {
      closePlayer();
      return;
    }
    if (kind === "save" || kind === "remove") {
      toggle();
      back();
      return;
    }
    if (kind === "list") {
      replace({ type: "picker", results: [top.t], title: top.t.title, anchor: top.anchor });
      return;
    }
    if (kind === "share") {
      share({ kind: "song", title: top.t?.title, artist: top.t?.artist, result: top.t }, show);
      back();
      return;
    }
    if (kind === "ficha") {
      /* «Ver ficha» sustituye al menu en su entrada: sin popstate, App no
         interpreta el cambio como un cierre y la hoja queda encima de la
         vista, como en el menu de la biblioteca. */
      return pickResultAction(kind, {
        t: top.t,
        nav,
        show,
        anchor: top.anchor,
        closeMenu: false,
        onFicha: (one, anchor) => replace({ type: "ficha", key: rowKey(one), t: one, anchor }),
      });
    }
    if (kind === "album" || kind === "artist") {
      /* «Ir a» abre una pagina: el menu y "Ahora suena" salen en un solo
         unwind y la pagina se abre desde la raiz. No se pide ademas un back:
         dos go() seguidos dejarian otra entrada muerta. «Ver ficha», en
         cambio, sigue abriendose por encima de la vista. */
      return pickResultAction(kind, {
        t: top.t,
        show,
        nav,
        anchor: top.anchor,
        closeMenu: false,
        onAlbum: (t, anchor) => {
          loadAlbumChunk();
          goTo({ ...npLinks({ result: t }, null).album.sheet, anchor });
        },
        onArtist: (t) => {
          const name = (t.artist || "").trim();
          const origin = { tab: nav.tab, label: ITEMS.find((i) => i.id === nav.tab)?.label ?? "" };
          /* Si el artista ya está en la biblioteca, abre su ficha local
             (como «Ir al artista» de una canción de la biblioteca); si no,
             la del catálogo. */
          const local = artistView(name, entries || []);
          if (local) return goTo(local);
          const link = npLinks({ result: t }, null).artist;
          if (link?.view) return goToCross ? goToCross(link.view, origin) : goTo(link.view);
          /* Sin id hay que buscar el nombre: mientras llega, un atras desmonta
             este menu. El token del padre (no un ref de aqui) dice si seguimos
             en el mismo sitio antes de navegar o de mostrar el aviso. */
          return goToArtistWhenCurrent({
            name: link?.name || name,
            entries: [{ artist: name, artist_id: t.extra?.artist_id }],
            resolve: async (who, list) => {
              loadArtistChunk();
              const { resolveArtistLink } = await import("../download/artistLink.js");
              return resolveArtistLink(who, list);
            },
            locationToken,
            onView: (view) => (goToCross ? goToCross(view, origin) : goTo(view)),
            onMiss: (who) => show?.(`No se encontró la página de ${who}`),
          });
        },
      });
    }
    return pickResultAction(kind, {
      t: top.t,
      onDownload: (one) => queueStore.enqueue({ items: [{ ...trackSpec(one, ""), fmt }] }),
      show,
      nav,
      anchor: top.anchor,
      locationToken,
    });
  };
  return (
    <MenuSurface
      groups={groups}
      title={top.t?.title || "sin título"}
      anchor={top.anchor}
      onPick={pick}
      onClose={back}
    />
  );
}

/* El menu de una cancion, la hoja de listas o la ficha del archivo de la
   entrada de arriba de la pila. `back` cierra (nav.back), `replace` cambia el
   menu por otra cosa y `goTo` por una pagina (ListenProvider). */
export default function Overlays({ top, byKey, entries, back, replace, goTo, goToCross, show, locationToken, storage, hideKeys, restoreFiles, refresh }) {
  const savedById = useSaved((s) => s.byId);
  /* La hoja de foto y el menu de un stream suelto no necesitan entrada de la
     biblioteca: en el segundo lo que viaja es el resultado de Buscar. */
  const bare = top.type === "art" || top.type === "npmenu" || Boolean(top.results || top.keys);
  const entry = bare ? null : byKey.get(top.key) || savedEntry(savedById.get(top.key));

  /* La biblioteca se refresco y la cancion ya no esta: no hay nada que mostrar. */
  useEffect(() => {
    if (!entry && !bare) back();
  }, [entry, bare, back]);

  if (top.type === "art") {
    return (
      <ArtSheet
        target={top.target}
        name={top.name}
        query={top.query || top.name}
        kind={top.kind}
        anchor={top.anchor}
        onClose={back}
      />
    );
  }
  if (top.type === "npmenu") return <NpResultMenu top={top} back={back} show={show} goTo={goTo} goToCross={goToCross} replace={replace} locationToken={locationToken} entries={entries} />;
  if (!entry && !bare) return null;

  if (top.type === "picker") {
    /* Una cancion de la biblioteca, o (sin fila de por medio) resultados de
       Buscar o todas las claves de un album. */
    return (
      <PlaylistPicker
        songKey={entry?.key}
        songKeys={top.keys}
        results={top.results}
        query={top.query}
        entries={entries}
        title={top.title ?? entry?.title}
        heading={top.heading}
        onChoose={top.onChoose}
        byKey={byKey}
        anchor={top.anchor}
        onNotice={show}
        onClose={back}
      />
    );
  }

  if (top.type === "file") {
    return <FileSheet entry={entry} storage={storage} anchor={top.anchor} onClose={back} />;
  }

  if (top.type === "delsong") {
    return (
      <DeleteAlbumSheet
        copy={songDeleteCopy({ title: entry.title, storage })}
        anchor={top.anchor}
        onClose={back}
        onConfirm={() => {
          back();
          removeEntry(entry, { show, hideKeys, restoreFiles, refreshLibrary: refresh });
        }}
      />
    );
  }

  const pick = (kind) => {
    if (kind === "closePlayer") {
      closePlayer();
      return;
    }
    if (kind === "share") {
      share({
        kind: "song",
        title: entry.title,
        artist: entry.artist,
        result: entry.song ? resultOf(entry.song) : null,
      }, show);
      back();
      return;
    }
    if (kind === "photo") {
      /* La hoja sustituye al menu: atras vuelve a la pagina, no al menu. */
      replace({
        type: "art",
        kind: "song",
        target: songTarget(entry),
        name: entry.title,
        query: `${entry.title} ${entry.artist}`,
        anchor: top.anchor,
      });
      return;
    }
    if (kind === "download") {
      /* Mi entrada en la cola del servidor: la misma que usa Buscar, con el
         resultado de Buscar que guardamos al anadir la cancion. */
      queueStore.enqueue({ items: [trackSpec(resultOf(entry.song), "")] });
      back();
      show(`Descargando «${entry.title}»`);
      return;
    }
    if (kind === "remove" && entry.downloaded) {
      /* La misma pregunta que el corazon. */
      replace({ type: "delsong", key: entry.key, anchor: top.anchor });
      return;
    }
    if (kind === "undownload" || kind === "remove") {
      /* Ocultar la fila al instante y cerrar: con el archivo quitado la guardada
         vuelve como fila de streaming, o desaparece del todo. */
      const hadFile = Boolean(entry.downloaded);
      deferredDelete({
        files: hadFile ? [entry.key] : [],
        sids: kind === "remove" && entry.sid ? [entry.sid] : [],
        name: entry.title,
        notice: kind === "undownload"
          ? `Se quitó la descarga de «${entry.title}»`
          : `Se quitó «${entry.title}»${hadFile ? " y se borró su archivo" : ""}`,
        show,
        hideKeys,
        restoreFiles,
        refreshLibrary: refresh,
      });
      back();
      return;
    }
    if (kind === "file") {
      replace({ type: "file", key: entry.key, anchor: top.anchor });
      return;
    }
    if (kind === "list") {
      replace({ type: "picker", key: entry.key, anchor: top.anchor });
      return;
    }
    if (kind === "unlist") {
      /* El mismo quitar y deshacer que la X de la fila. */
      playlists.dropKey(top.playlistId, entry.key, show);
      back();
      return;
    }
    if (kind === "album") {
      goTo({ type: "album", id: albumId(entry) });
      return;
    }
    if (kind === "artist") {
      goTo({ type: "artist", id: artistId(entry) });
      return;
    }
    const [track] = tracksFor([entry], byKey, savedById, keyUrl);
    /* Con el motor parado las dos opciones arrancan la cancion: el aviso tiene
       que decir eso y no "a continuacion". */
    const idle = !engine.getState().track;
    const done = kind === "next" ? engine.playNext(track) : engine.enqueue(track);
    back();
    show(queueNotice(idle, done, kind === "next"));
  };

  return <TrackMenu entry={entry} anchor={top.anchor} point={top.point} onClose={back} onPick={pick} closePlayer={top.closePlayer} inList={Boolean(top.playlistId)} />;
}
