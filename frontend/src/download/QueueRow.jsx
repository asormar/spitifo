import { useEffect, useRef, useState } from "react";
import { fmtSize } from "../shared/format.js";
import { nudge } from "../shared/nudge.js";
import { pausedText, resumingText } from "./albumText.js";
import { noticeFromJob } from "./searchPlan.js";
import { Icon } from "./icons.jsx";
import { BUSY_STATES } from "./queueStore.js";
import "./queueRows.css";

/* R05: la fila de la cola cuenta su propio fallo, en su sitio. El motivo nunca
   sale de `item.error` (es el inglés de yt-dlp): sale de noticeFromJob. */
const BOT_TEXT = "YouTube pide comprobar que no eres un robot.";

function itemText(i, offline) {
  if (i.status === "done") return i.match === "partial" ? "Parecido: otra versión" : "Descargada";
  if (i.status === "cancelled") return "Cancelada";
  if (i.status === "error") {
    return i.error_code === "youtube_bot_check" ? BOT_TEXT : noticeFromJob(i).text;
  }
  if (i.status === "queued") return "En cola";
  if (i.resumedFrom != null) return resumingText(i.resumedFrom);
  if (offline) return pausedText(i.progress);
  /* Sin tamaño conocido se dice lo bajado, nunca un % inventado. */
  return `Descargando · ${i.progress === null ? fmtSize(i.downloaded_bytes / 1048576) || "…" : `${Math.round(i.progress || 0)} %`}`;
}

export default function QueueRow({ item, offline, onRetry, onCancel, onImportCookies }) {
  const row = useRef(null);
  const tried = useRef(false);
  const [running, setRunning] = useState(false);

  /* El espejo manda la frase final: mientras el item sigue ocupado la fila se
     queda en «Bajando…»; al cerrar en error vuelve el motivo y se menea. */
  useEffect(() => {
    if (!tried.current || BUSY_STATES.has(item.status)) return;
    tried.current = false;
    setRunning(false);
    /* Tras el reintento la fila se repinta con su nueva clase; el meneo va
       DESPUES de ese repintado para que no se lo coma el className. */
    if (item.status === "error") setTimeout(() => nudge(row.current), 0);
  }, [item.status]);

  const retry = async () => {
    tried.current = true;
    setRunning(true);
    try {
      await onRetry?.(item.id);
    } catch {
      tried.current = false;
      setRunning(false);
      nudge(row.current);
    }
  };

  const failed = item.status === "error" && !running;
  const ok = item.status === "done";
  const bot = failed && item.error_code === "youtube_bot_check";
  const gone = failed && item.error_code === "unavailable";
  const busy = BUSY_STATES.has(item.status) && !running;
  const pct = running ? 0.1 : Math.min(1, Math.max(0, (item.progress || 0) / 100));

  return (
    <li ref={row} className={`ql__row${failed ? " err" : ""}${ok ? " ok" : ""}`}>
      <span className="ql__tt">
        <b>{item.title}</b>
        <span>{running ? "Bajando…" : itemText(item, offline)}</span>
        <span className="ql__bar" aria-hidden="true">
          <i style={{ transform: `scaleX(${pct})` }} />
        </span>
      </span>
      <span className="ql__trail">
        {busy ? (
          <button type="button" className="ql__x" aria-label={`Cancelar ${item.title}`} onClick={() => onCancel?.(item.id)}>
            <Icon name="X" size="md" />
          </button>
        ) : bot ? (
          <button type="button" className="vf ql__cbtn" onClick={onImportCookies}>
            Importar cookies
          </button>
        ) : (failed && !gone) || item.status === "cancelled" ? (
          <button type="button" className="ql__x ql__ibtn" aria-label={`Reintentar ${item.title}`} onClick={retry}>
            <Icon name="ArrowClockwise" size="sm" />
          </button>
        ) : ok ? (
          <span className="ql__ok"><Icon name="Check" size="sm" /></span>
        ) : null}
      </span>
    </li>
  );
}
