import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.jsx";
import { API, errMsg, fetchErr } from "../shared/api.js";
import { cookieStatus } from "./storageInfo.js";
import SettingsSkeleton from "./SettingsSkeleton.jsx";
import RetryError from "./RetryError.jsx";

/* ---------------------------------------------------------------------------
   COOKIES DE YOUTUBE (ultimo recurso)
   YouTube a veces pide verificar que no eres un bot. Importar un cookies.txt de
   una sesion iniciada es la salida, pero el backend SOLO lo usa como reintento
   cuando el muro aparece: nunca en el primer intento. El archivo se guarda
   cifrado en el servidor (DPAPI); esta pantalla nunca muestra su contenido.
   Ver backend/app/youtube_cookies.py.
   ------------------------------------------------------------------------- */
function fmtImportDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("es-ES", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

export default function YouTubeCookies({ focus }) {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  /* Que accion esta en vuelo, para el spinner de 16 px de SU boton: no puede
     ser optimista (depende de que el backend confirme el archivo). */
  const [busyAction, setBusyAction] = useState(null);
  const [err, setErr] = useState(null);
  const fileRef = useRef(null);
  const boxRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API}/youtube/cookies`);
      const d = await r.json();
      if (!r.ok) throw new Error(String(r.status));
      setInfo(d);
      setErr(null);
    } catch (e) {
      setErr(fetchErr(e, "No se pudo leer el estado de las cookies."));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /* El aviso de "verifica que no eres un bot" abre este bloque: lo trae a la vista. */
  useEffect(() => {
    if (focus) boxRef.current?.scrollIntoView({ block: "nearest" });
  }, [focus]);

  const onPick = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setBusyAction("import");
    setErr(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await fetch(`${API}/youtube/cookies`, { method: "POST", body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(errMsg(d, "No se pudo importar el archivo."));
        return;
      }
      setInfo(d);
    } catch (e2) {
      setErr(fetchErr(e2, "No se pudo importar el archivo."));
    } finally {
      setBusy(false);
      setBusyAction(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const remove = async () => {
    setBusy(true);
    setBusyAction("remove");
    setErr(null);
    try {
      const r = await fetch(`${API}/youtube/cookies`, { method: "DELETE" });
      if (!r.ok) throw new Error(String(r.status));
      await load();
    } catch (e) {
      setErr(fetchErr(e, "No se pudo quitar las cookies."));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  if (!info && !err) {
    return (
      <div className="settings__card" ref={boxRef}>
        <SettingsSkeleton label="Comprobando cookies…" />
      </div>
    );
  }

  const configured = Boolean(info?.configured);
  const state = cookieStatus(info, fmtImportDate);

  return (
    <div className="settings__card" ref={boxRef}>
      <div className="settings__ckhead">
        <span className="settings__cklabel">
          <Icon name="Cookie" size="sm" />
          Estado
        </span>
        <span className="settings__ckstate">{state}</span>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".txt,text/plain"
        className="settings__file"
        onChange={onPick}
      />
      <div className="settings__ckacts">
        <button
          type="button"
          className="settings__btn settings__btn--acc"
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          aria-busy={busyAction === "import" || undefined}
        >
          {busyAction === "import" ? (
            <>
              <Icon name="ArrowClockwise" size="sm" className="spin" />
              Guardando…
            </>
          ) : configured ? (
            "Reemplazar cookies.txt"
          ) : (
            "Importar cookies.txt"
          )}
        </button>
        {configured && (
          <button
            type="button"
            className="settings__btn settings__btn--ghost"
            onClick={remove}
            disabled={busy}
            aria-busy={busyAction === "remove" || undefined}
          >
            <Icon name={busyAction === "remove" ? "ArrowClockwise" : "Trash"} size="sm" className={busyAction === "remove" ? "spin" : undefined} />
            {busyAction === "remove" ? "Guardando…" : "Quitar"}
          </button>
        )}
      </div>
      <p className="settings__note">
        Si YouTube frena las descargas desde este equipo, puedes esperar un rato y
        volver a intentarlo, o buscar en Todas las fuentes.
      </p>
      <details className="settings__advanced">
        <summary>Ayuda avanzada</summary>
        <p className="settings__note">
          Exporta un <code>cookies.txt</code> desde una ventana privada con sesión
          iniciada en YouTube. Solo se usa si YouTube pide verificar que no eres un
          bot. Usar tu cuenta tiene riesgo de bloqueo: conviene una cuenta
          secundaria.
        </p>
      </details>
      {/* Sin estado leido, el error es de la carga: se puede reintentar. */}
      {!info && err ? (
        <RetryError text={err} onRetry={load} />
      ) : (
        err && (
          <p className="settings__err" role="alert">
            {err}
          </p>
        )
      )}
    </div>
  );
}
