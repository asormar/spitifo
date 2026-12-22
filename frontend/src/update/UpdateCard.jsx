import { useEffect, useRef, useState } from "react";
import { API } from "../shared/api.js";
import { Icon } from "../settings/icons.jsx";
import { EVENT, install } from "./bridge.js";
import "./update.css";

/* ---------------------------------------------------------------------------
   AVISO DE VERSION NUEVA (T100)

   Una tarjeta que no bloquea: en una esquina en el PC y sobre el reproductor
   en el telefono. Avisa, descarga y termina en el mismo sitio. «Ahora no» la
   calla hasta la version siguiente (se guarda la version callada, no un "no
   avisar mas"). Sin `available` en /api/update no pinta nada: modo
   desarrollo, sin red, misma version o sin el archivo verificable.
   ------------------------------------------------------------------------- */

export const SKIP_KEY = "spitifo.update.skip";
/* Que no compita con lo que pinta el arranque. */
const ASK_MS = 3000;
/* La app puede quedar abierta dias: se vuelve a mirar cada hora y al volver a
   ella, sin repetir antes de AGAIN_MS. A GitHub pregunta el backend, que
   guarda la respuesta (update.py). */
const EVERY_MS = 60 * 60 * 1000;
export const AGAIN_MS = 10 * 60 * 1000;

const mb = (bytes) => (bytes / 1e6).toFixed(1).replace(".", ",");
const KEEP = "Tu música y tus ajustes se conservan.";

function skipped(version) {
  try {
    return localStorage.getItem(SKIP_KEY) === version;
  } catch {
    return false;
  }
}

export default function UpdateCard({ delay = ASK_MS }) {
  const [info, setInfo] = useState(null);
  const [st, setSt] = useState(null);

  /* Con una instalacion en marcha (o su error a la vista) la tarjeta sigue
     hablando de esa version: no se cambia por otra. */
  const busyRef = useRef(false);
  busyRef.current = Boolean(st);

  useEffect(() => {
    let asked = -Infinity;
    const ask = () => {
      if (document.visibilityState === "hidden" || busyRef.current) return;
      if (Date.now() - asked < AGAIN_MS) return;
      asked = Date.now();
      fetch(`${API}/update`)
        .then((r) => r.json())
        .then((d) => d?.available && !skipped(d.latest) && !busyRef.current && setInfo(d))
        .catch(() => {});
    };
    /* Antes de la primera consulta, volver a la app no la adelanta. */
    let every;
    const t = setTimeout(() => {
      ask();
      every = setInterval(ask, EVERY_MS);
      document.addEventListener("visibilitychange", ask);
    }, delay);
    const on = (e) => setSt(e.detail?.error === "cancelled" ? null : e.detail);
    window.addEventListener(EVENT, on);
    return () => {
      clearTimeout(t);
      clearInterval(every);
      document.removeEventListener("visibilitychange", ask);
      window.removeEventListener(EVENT, on);
    };
  }, [delay]);

  if (!info) return null;
  const v = info.latest;
  const size = mb(info.asset.size);
  const later = () => {
    try {
      localStorage.setItem(SKIP_KEY, v);
    } catch {
      /* Sin almacenamiento se calla solo esta vez. */
    }
    setInfo(null);
  };
  /* Desde «confirm», Android reabre su ventana con lo ya descargado. */
  const go = (phase = "download") => {
    setSt({ phase, progress: 0 });
    install(info);
  };
  const cell = navigator.connection?.type === "cellular";
  const phase = st?.phase;
  const pct = Math.round((st?.progress || 0) * 100);
  const bad = st?.error === "checksum" || st?.error === "signature";

  let icon = "ArrowCircleUp";
  let title = "Hay una versión nueva";
  let sub = `spitifo ${v}${cell ? "" : ` · ${size} MB`}`;
  let text = KEEP;
  let acts = ["Actualizar", () => go()];
  if (phase === "download") {
    title = `Descargando la versión ${v}`;
    sub = `${mb((st.progress || 0) * info.asset.size)} de ${size} MB`;
    text = "Puedes seguir usando spitifo mientras tanto.";
    acts = null;
  } else if (phase === "verify") {
    title = "Comprobando la descarga";
    sub = null;
    text = "Nos aseguramos de que el archivo es el original. Tarda unos segundos.";
    acts = null;
  } else if (phase === "install") {
    icon = "CheckCircle";
    title = "Lista para instalar";
    sub = null;
    text = window.SpitifoAndroid
      ? `Android te pedirá confirmación. spitifo se cerrará y la música se detendrá; al terminar, toca «Abrir». ${KEEP}`
      : `spitifo se cerrará y volverá a abrirse ya actualizada. La música se detiene mientras tanto. ${KEEP}`;
    acts = null;
  } else if (phase === "confirm") {
    icon = "CheckCircle";
    title = "Falta tu confirmación";
    sub = null;
    text = `Android sigue esperando tu respuesta. Toca «Instalar» para volver a ver su ventana. ${KEEP}`;
    acts = ["Instalar", () => go("install")];
  } else if (phase === "error") {
    const net = st?.error === "network";
    icon = bad || !net ? "Warning" : "WifiSlash";
    title = bad ? "No instalamos el archivo" : net ? "No se pudo descargar" : "No se pudo actualizar";
    sub = null;
    text = bad
      ? `Lo que se descargó no coincide con el original, así que lo borramos. Sigues en la versión ${info.current}. ${KEEP}`
      : net
        ? `Revisa tu conexión a internet y vuelve a intentarlo. ${KEEP}`
        : `Sigues en la versión ${info.current}. Vuelve a intentarlo más tarde. ${KEEP}`;
    acts = [bad ? "Descargar de nuevo" : "Reintentar", () => go()];
  }
  const busy = phase === "download" || phase === "verify";

  return (
    <div className={phase ? "stream-note upd" : "stream-note upd upd--offer"} role="status" aria-live="polite">
      <div className="upd__card">
        <p className="upd__head">
          <Icon name={icon} size="md" />
          <span>
            <b>{title}</b>
            {sub && <span className="upd__sub">{sub}</span>}
          </span>
          {phase === "download" && <b>{pct} %</b>}
        </p>
        {busy && (
          <span className="upd__bar" aria-hidden="true">
            <span style={{ transform: `scaleX(${phase === "verify" ? 1 : st.progress || 0})` }} />
          </span>
        )}
        {cell && !phase && (
          <p className="upd__cell">Estás usando datos móviles: la descarga gasta {size} MB.</p>
        )}
        <p>{text}</p>
        {acts && (
          <div className="upd__acts">
            <button type="button" className="btn btn--acc" onClick={acts[1]}>
              {acts[0]}
            </button>
            <button type="button" className="btn btn--ghost" onClick={later}>
              Ahora no
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
