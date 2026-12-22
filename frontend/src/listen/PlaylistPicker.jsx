import { useEffect, useRef, useState } from "react";
import Sheet, { SheetBar } from "../shared/Sheet.jsx";
import { Icon } from "./icons.jsx";
import { Mosaic } from "./cards.jsx";
import { mosaicTones, songs } from "./home.js";
import { playlists, usePlaylists } from "./playlists.js";
import { saved, useSaved } from "./saved.js";
import { saveResults } from "./saveSong.js";
import { mosaicSources } from "./libraryView.js";
import { keyUrl } from "../shared/api.js";
import "./menus.css";
import "./playlists.css";

/* Cuanto se ve el check antes de cerrar la hoja. */
const DONE_MS = 500;

/* ---------------------------------------------------------------------------
   AÑADIR A UNA LISTA

   Hoja para elegir a que lista va una cancion (shared/Sheet.jsx: sube desde
   abajo en telefono; desde 960 px, tarjeta centrada de 400). La misma desde el
   menu de una fila (la biblioteca, donde vive en la pila de navegacion y la
   cierra nav.back) y desde "Ahora suena", que la abre con su propio estado.
   La barra de selección de PC (app/BulkBar.jsx) la abre con `songKeys`
   (todas las elegidas) y `heading`, sin canción que nombrar en el titulo.
   Los menus de Buscar y del album la abren con `results` (resultados que quiza
   aun no estan en la biblioteca): al elegir lista se guardan los que falten y
   luego se anaden, y el aviso lo dice y deja deshacer las dos cosas.
   Todas pasan `byKey` (el mapa de la biblioteca) para los mosaicos.

   No guarda nada propio: elige con playlists.addKeys / playlists.create y
   avisa al que la abrio (`onNotice`) para que lo diga en SU aviso, porque el
   de una pantalla oculta no se ve. Quien la abre devuelve el foco al cerrar.
   ------------------------------------------------------------------------- */

/* Campo de nombre en linea (crear y renombrar). Enter envia y Escape cancela.
   El Escape no sale de aqui: no debe cerrar tambien el detalle ni la vista. */
export function NameField({ value = "", label, placeholder = "Nombre de la lista", submit, onSubmit, onCancel }) {
  const [text, setText] = useState(value);
  const name = text.trim();
  /* `autoFocus` solo vale una vez por documento: al reabrir el campo sobre la
     misma pagina el foco quedaba en el boton que lo abrio o en `body`. */
  const input = useRef(null);
  useEffect(() => input.current?.focus?.({ preventScroll: true }), []);

  return (
    <form
      className="nfield"
      onSubmit={(e) => {
        e.preventDefault();
        if (name) onSubmit(name);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onCancel();
      }}
    >
      <input
        ref={input}
        autoFocus
        value={text}
        maxLength={100}
        aria-label={label}
        placeholder={placeholder}
        autoComplete="off"
        onFocus={(e) => e.target.select()}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" className="lbtn lbtn--go" disabled={!name}>
        {submit}
      </button>
      <button type="button" className="lbtn" onClick={onCancel}>
        Cancelar
      </button>
    </form>
  );
}

/* El mosaico de una lista en una hoja: la portada elegida o cuatro portadas
   reales; con menos de cuatro, una a toda la casilla. `tones` es el color de
   cada casilla y lo que queda si no hay ninguna portada. */
export function ListMosaic({ p, byKey, tones = [] }) {
  const savedById = useSaved((s) => s.byId);
  const found = p.cover_key
    ? [keyUrl(p.cover_key)]
    : byKey
      ? mosaicSources(p.keys, byKey, savedById, keyUrl)
      : [];
  const srcs = found.length < 4 ? found.slice(0, 1) : found;
  return <Mosaic tones={srcs.length ? tones.slice(0, srcs.length) : tones} srcs={srcs} className="mos--pl" />;
}

/* La cola de una fila tocada: gira mientras trabaja y acaba en check. `.sp`
   llega con progress.css, que el shell pide al montarse (ProgressStack). */
const Wait = ({ ok }) => (
  <span className={ok ? "pl__end pl__ok" : "pl__end sp"}>
    {ok && <Icon name="Check" size="sm" />}
  </span>
);

function Row({ p, byKey, wait, onPick }) {
  const tones = byKey ? mosaicTones(p.keys, byKey) : [];
  const mine = wait?.id === p.id;
  return (
    <button
      type="button"
      className="mi pl"
      aria-busy={(mine && !wait.ok) || undefined}
      onClick={() => onPick(p)}
    >
      <ListMosaic p={p} byKey={byKey} tones={tones} />
      <span className="pl__x">
        <span className="pl__n">{p.name}</span>
        <span className="pl__c">{songs(p.keys.length)}</span>
      </span>
      {mine && <Wait ok={wait.ok} />}
    </button>
  );
}

export default function PlaylistPicker({ songKey, songKeys, results, query = "", entries, title, heading, onChoose, onClose, onNotice, anchor, byKey }) {
  const list = usePlaylists((s) => s.list);
  const ready = usePlaylists((s) => s.ready);
  const error = usePlaylists((s) => s.error);
  const errorCode = usePlaylists((s) => s.errorCode);
  const [naming, setNaming] = useState(false);
  const newRef = useRef(null);
  /* La fila que se esta anadiendo ({ id, ok }). `taken` frena el segundo toque,
     que puede llegar antes del repintado. */
  const [wait, setWait] = useState(null);
  const taken = useRef(false);
  /* Una canción (`songKey`) o la selección entera (`songKeys`, barra de PC):
     es lo único que cambia, la hoja es la misma. `heading` sustituye el
     «Añadir «titulo» a…» cuando no hay una canción que nombrar. */
  const keys = songKeys ?? (songKey ? [songKey] : []);
  /* Varias canciones: el aviso va en plural («Añadidas a…»). */
  const many = (results ? results.length + (songKeys?.length ?? 0) : keys.length) > 1;
  const label = heading ?? `Añadir «${title}» a…`;

  useEffect(() => {
    playlists.load();
  }, []);

  /* Con el check a la vista, la hoja se cierra sola. Cerrada antes a mano no
     hay que cerrar nada mas: otro `back` se llevaria la pagina de debajo. */
  useEffect(() => {
    if (!wait?.ok) return undefined;
    const t = setTimeout(onClose, DONE_MS);
    return () => clearTimeout(t);
  }, [wait?.ok]);

  /* En captura y antes que el resto de manejadores de Escape de la pagina
     (cerrar el detalle, o la vista "Ahora suena" entera). El campo de nombre
     lo gestiona solo: cancela el campo, no la hoja. */
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape" || e.target.closest?.(".nfield")) return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  /* Todo lo que entra en una lista tiene que estar en la biblioteca: con
     `results`, lo que suena por streaming se guarda primero (la foto se
     actualiza al instante) y solo despues se anade su clave a la lista.
     Con `onChoose`, de guardar y avisar se ocupa quien la abrio (muchas
     canciones que aun hay que buscar): la hoja se cierra al elegir.
     `apply(claves)` devuelve las claves que de verdad eran nuevas en ella. */
  const pick = async (id, apply, name) => {
    if (taken.current) return;
    taken.current = true;
    if (onChoose) {
      onClose();
      onChoose({ id, name, apply });
      return;
    }
    setWait({ id });
    let out = { keys, fresh: [], skipped: 0 };
    if (results) {
      out = await saveResults(results, query, { entries, byKey });
      if (!out?.keys.length) {
        taken.current = false;
        setWait(null);
        /* El tercer argumento dice que no se añadió nada: quien avisa no debe
           dar la selección por guardada (la barra la conserva al cerrar). */
        onNotice(`No se pudo guardar «${title}». No se añadió a la lista. Inténtalo de nuevo.`, undefined, false);
        return;
      }
    }
    const [listId, added] = apply(results ? [...(songKeys ?? []), ...out.keys] : keys);
    const s = many ? "s" : "";
    const note = (added.length
      ? `Añadida${s} a «${name}»${out.fresh.length ? ` y guardada${s} en tu biblioteca` : ""}`
      : `Ya estaba${many ? "n" : ""} en «${name}»`) + (out.skipped ? ` · ${out.skipped} sin añadir (solo 30 s)` : "");
    /* Deshacer solo si esta accion guardo algo: quita lo anadido (y la lista,
       si la creo y se queda vacia) y deja la biblioteca como estaba. Si no,
       el aviso es el de siempre. */
    if (!out.fresh.length) onNotice(note);
    else {
      onNotice(note, {
        label: "Deshacer",
        run: async () => {
          playlists.removeKeys(listId, added);
          if (id === "new" && !playlists.getState().list.find((p) => p.id === listId)?.keys.length) playlists.remove(listId);
          if (!(await saved.remove(out.fresh))) onNotice(`No se pudo quitar «${title}» de tu biblioteca`, undefined, false);
        },
      });
    }
    setWait({ id, ok: true });
  };

  const add = (p) => pick(
    p.id,
    (ks) => {
      const had = new Set(p.keys);
      playlists.addKeys(p.id, ks);
      return [p.id, ks.filter((k) => !had.has(k))];
    },
    p.name
  );

  const create = (name) => pick(
    "new",
    (ks) => [playlists.create(name, ks), [...new Set(ks)]],
    name
  );

  return (
    <Sheet title={label} onClose={onClose} anchor={anchor} sm>
      <SheetBar title={label} onClose={onClose} />
      {!ready ? (
        <p className="lnote">
          {!error
            ? "Cargando listas…"
            : errorCode === "reconnect_required"
              ? "Tu sesión de Google Drive ha caducado."
              : "No se pudieron cargar las listas."}
          {error && errorCode !== "reconnect_required" && (
            <>
              <br />
              <button type="button" className="vf" data-autofocus="" onClick={() => playlists.load(true)}>
                Reintentar
              </button>
            </>
          )}
        </p>
      ) : (
        <div className="mlist">
          <button ref={newRef} type="button" className="mi" data-autofocus="" onClick={() => setNaming(true)}>
            <Icon name="Plus" size="lg" />
            Nueva lista
            {wait?.id === "new" && <Wait ok={wait.ok} />}
          </button>
          {naming && (
            <NameField
              label="Nombre de la nueva lista"
              submit="Crear"
              onSubmit={create}
              onCancel={() => {
                setNaming(false);
                requestAnimationFrame(() => newRef.current?.focus({ preventScroll: true }));
              }}
            />
          )}
          {list.filter((p) => !p.is_folder).map((p) => (
            <Row key={p.id} p={p} byKey={byKey} wait={wait} onPick={add} />
          ))}
        </div>
      )}
    </Sheet>
  );
}
