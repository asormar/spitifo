import { rowKey } from "../shared/api.js";
import { Icon } from "./icons.jsx";
import { useJob } from "./jobsStore.js";
import { queueStore } from "./queueStore.js";
import { dlState, dlText, dlWaiting } from "./searchPlan.js";

/* El estado de descarga de un resultado: el job del jobsStore y
   los Sets de la pantalla. useJob repinta SOLO esta fila con cada sondeo. */
export function useDl(t, busy, downloaded) {
  return dlState({ busy, job: useJob(rowKey(t)), downloaded });
}

/* ---------------------------------------------------------------------------
   BOTON DE DESCARGA

   Un circulo: bajar en reposo, un anillo con el progreso mientras corre (en
   cola, descargando, procesando), un check al terminar (sigue pulsable para
   volver a bajarlo). El anillo se pinta con --p, que cambia con cada sondeo
   pero no se anima; sin tamaño conocido es un arco que gira. En curso, pulsarlo
   cancela; solo hasta que la cola responde no hace nada (aria-disabled, para no
   perder el foco).
   ------------------------------------------------------------------------- */

export default function DlRing({ t, name, busy, downloaded, onDl, small = false }) {
  const s = useDl(t, busy, downloaded);
  const wait = dlWaiting(s);
  const stop = wait && s.id !== "direct";
  const title = name || t.title || "este resultado";
  const done = s.id === "done";
  const failed = s.id === "err";
  const idle = !wait && !done && !failed;

  /* Nombre estable mientras corre: el porcentaje no puede renombrar el boton en
     cada sondeo. El progreso vive en el progressbar de dentro, sin live region.
     Un fallo se queda fallido (con su motivo) hasta un reintento con exito: el
     propio click reintenta, como cualquier otro estado de este boton. */
  return (
    <button
      type="button"
      className={small ? "dlr dlr--sm" : "dlr"}
      data-s={s.pct === null ? "direct" : s.id}
      aria-disabled={(wait && !stop) || undefined}
      aria-label={
        idle
          ? `Descargar ${title}`
          : done
            ? `Descargado: ${title}`
            : failed
              ? `${dlText(s)}. Reintentar descarga de ${title}`
              : stop
                ? `Cancelar descarga de ${title}`
                : dlText(s)
      }
      title={
        idle
          ? "Descargar a la biblioteca"
          : done
            ? "Descargado: pulsa para volver a descargarlo"
            : failed
              ? "Pulsa para reintentar"
              : stop
                ? `Cancelar descarga · ${dlText(s)}`
                : undefined
      }
      style={wait ? { "--p": `${s.pct}%` } : undefined}
      onClick={(e) => (stop ? queueStore.cancelRow(rowKey(t)) : !wait && onDl(t, e.currentTarget))}
    >
      {wait ? (
        <span className="ring" role="progressbar" aria-valuenow={s.pct ?? undefined}>
          <i />
        </span>
      ) : (
        <Icon name={done ? "Check" : failed ? "ArrowClockwise" : "DownloadSimple"} size={small ? "md" : "lg"} />
      )}
    </button>
  );
}
