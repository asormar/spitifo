import { useEffect, useRef, useState } from "react";
import Sheet from "../shared/Sheet.jsx";
import { Icon } from "./icons.jsx";
import { Mosaic } from "./cards.jsx";
import { mosaicTones, songs } from "./home.js";
import { playlists, usePlaylists } from "./playlists.js";
import { saved } from "./saved.js";
import { maybeAutoDownload } from "./saveSong.js";
import "./menus.css";
import "./playlists.css";

/* ---------------------------------------------------------------------------
   AÑADIR A UNA LISTA

   Hoja para elegir a que lista va una cancion (shared/Sheet.jsx: sube desde
   abajo en telefono; desde 960 px, tarjeta centrada de 400). La misma desde el
   menu de una fila (la biblioteca, donde vive en la pila de navegacion y la
   cierra nav.back) y desde "Ahora suena", que la abre con su propio estado.
   Las dos pasan `byKey` (el mapa de la biblioteca) para los mosaicos.

   No guarda nada propio: elige con playlists.addKeys / playlists.create y
   avisa al que la abrio (`onNotice`) para que lo diga en SU aviso, porque el
   de una pantalla oculta no se ve. Quien la abre devuelve el foco al cerrar.
   ------------------------------------------------------------------------- */

/* Campo de nombre en linea (crear y renombrar). Enter envia y Escape cancela.
   El Escape no sale de aqui: no debe cerrar tambien el detalle ni la vista. */
export function NameField({ value = "", label, submit, onSubmit, onCancel }) {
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
        placeholder="Nombre de la lista"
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

function Row({ p, byKey, onPick }) {
  const tones = byKey ? mosaicTones(p.keys, byKey) : [];
  return (
    <button type="button" className="mi pl" onClick={() => onPick(p)}>
      <Mosaic tones={tones} className="mos--pl" />
      <span className="pl__x">
        <span className="pl__n">{p.name}</span>
        <span className="pl__c">{songs(p.keys.length)}</span>
      </span>
    </button>
  );
}

export default function PlaylistPicker({ songKey, title, onClose, onNotice, anchor, byKey, savedRecord = null }) {
  const list = usePlaylists((s) => s.list);
  const ready = usePlaylists((s) => s.ready);
  const error = usePlaylists((s) => s.error);
  const errorCode = usePlaylists((s) => s.errorCode);
  const [naming, setNaming] = useState(false);
  const newRef = useRef(null);
  const label = `Añadir «${title}» a…`;

  useEffect(() => {
    playlists.load();
  }, []);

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

  const done = (text) => {
    onNotice(text);
    onClose();
  };

  /* Todo lo que entra en una lista tiene que estar en la biblioteca. Si el
     tema suena por streaming, se guarda primero (la foto se actualiza al
     instante) y solo despues se anade su id a la lista. */
  const pick = async (apply, message) => {
    if (savedRecord) {
      if (!(await saved.save(savedRecord))) {
        onNotice(`No se pudo guardar «${title}». No se añadió a la lista. Inténtalo de nuevo.`);
        return;
      }
      maybeAutoDownload(savedRecord, null, {
        downloaded: Boolean(byKey?.get(songKey)?.downloaded),
      });
    }
    done(message(apply()));
  };

  const add = (p) => pick(
    () => playlists.addKeys(p.id, [songKey]),
    (added) => (added ? `Añadida a «${p.name}»` : `Ya estaba en «${p.name}»`)
  );

  const create = (name) => pick(
    () => playlists.create(name, [songKey]),
    () => `Añadida a «${name}»`
  );

  return (
    <Sheet title={label} onClose={onClose} anchor={anchor} sm>
      <div className="sh__bar">
        <h2 className="sh__bt">{label}</h2>
        <button type="button" className="cbtn cbtn--sm" aria-label="Cerrar" onClick={onClose}>
          <Icon name="X" size="sm" />
        </button>
      </div>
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
          {list.map((p) => (
            <Row key={p.id} p={p} byKey={byKey} onPick={add} />
          ))}
        </div>
      )}
    </Sheet>
  );
}
