import "./progress.css";
import { useEffect } from "react";
import { Icon } from "../shared/icons.jsx";
import { HAPTIC, haptic } from "../shared/haptics.js";
import { useNav } from "../app/useNav.js";
import { requestReveal } from "../listen/revealRequest.js";
import { JOB_DISMISS_MS } from "./constants.js";
import { useJobs } from "./jobsStore.js";
import { dlState, dlText } from "./dlState.js";

/* La clave del archivo guardado (fileKey) manda; la de la fila es respaldo. */
export function revealTarget(job) {
  return job?.fileKey || job?.key || null;
}

/* Un toast por descarga suelta y uno por grupo ya cerrado (las pistas de un
   grupo no tienen tarjeta). Con dos a la vez se apilan en columna: el
   primero se apila pegado al borde inferior. Cada uno se retira solo a los 5 s
   de terminar, con su propio temporizador (jobsStore), tambien los fallidos: la
   tarjeta sale del DOM, porque invisible se comeria los toques. Lo monta el
   shell: la pantalla de Buscar puede estar oculta mientras la descarga sigue.
   `inline`: en escritorio las mismas tarjetas van dentro del menu lateral, sin
   flotar. */
export function ProgressStack({ inline = false }) {
  /* Una cancelada la quito tu: su tarjeta sale en el acto, sin texto que explicar. */
  const lista = Object.values(useJobs()).filter((j) => !j.cardGone && !j.grouped && j.status !== "cancelled");
  const varios = lista.length > 1;
  /* Siempre montado: una region viva que aparece junto con su contenido no se
     anuncia de forma fiable. Vacia no pinta nada. */
  return (
    <div className={inline ? "jobs" : `progstack ${varios ? "is-multi" : ""}`} aria-live="polite">
      {lista.map((j, i) => (
        <ProgressBar key={j.key || j.title + i} job={j} />
      ))}
    </div>
  );
}

export function ProgressBar({ job }) {
  const nav = useNav();
  const pct = Math.round(job?.progress || 0);
  const done = job?.status === "done";
  /* Tambien la tarjeta que nace terminada (grupo, descarga directa). */
  useEffect(() => {
    if (done) haptic(HAPTIC.CONFIRM);
  }, [done]);
  if (!job || job.status === "cancelled") return null;
  const failed = job.status === "error";
  /* El tope de espera se vencio o el job ya no existe: no fallo, pero tampoco
     se puede seguir mirando. No es "descargando" porque ya no lo sabemos. */
  const halted = job.status === "timeout" || job.status === "gone";
  /* Sin tamaño conocido, la barra queda vacia y sin cifra: gira el icono. */
  const blind = !done && job?.progress === null;
  const shown = done ? 100 : blind ? 0 : Math.max(pct, 2);
  /* La unica superficie autorizada para anunciar que termino: 5 s, una accion.
     El toast global y el aviso de pantalla no repiten lo mismo. */
  const revealInLibrary = () => {
    const target = revealTarget(job);
    if (target) requestReveal(target);
    nav.goTo("library", { type: "library", sort: "recent" });
  };
  return (
    <div
      className={`prog ${done ? "is-done" : ""} ${failed || halted ? "is-failed" : ""}`}
      style={{ "--dismiss": `${JOB_DISMISS_MS}ms` }}
    >
      <div className="prog__top">
        <span className="prog__ico">
          {failed || halted ? (
            <Icon name="Warning" size="md" />
          ) : done ? (
            <Icon name="Check" size="md" />
          ) : (
            <span className="sp" aria-hidden="true" />
          )}
        </span>
        {/* El resumen de un grupo ya trae su nombre y ocupa la linea entera. */}
        {!job.summary && <span className="prog__title">{job.title}</span>}
        {/* El porcentaje cambia cada ~700 ms: solo se anuncian los estados finales. */}
        <span
          className="prog__state"
          style={job.summary && { flex: 1 }}
          aria-hidden={done || failed || halted ? undefined : true}
        >
          {job.summary
            ? job.summary
            : failed
            ? dlText(dlState({ job }))
            : done
            ? "Listo, está en tu biblioteca"
            : halted
            ? job.status === "gone"
              ? "Ya no podemos seguir la descarga. Puede que aparezca en tu biblioteca cuando termine."
              : "La descarga sigue en segundo plano."
            : dlText(dlState({ busy: true, job }))}
        </span>
      </div>
      <div
        className="prog__bar"
        role="progressbar"
        aria-label="Progreso de la descarga"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={done ? 100 : blind ? undefined : pct}
      >
        <div className="prog__fill" style={{ transform: `scaleX(${shown / 100})` }} />
      </div>
      {done && !job.summary && (
        <button type="button" className="prog__act" onClick={revealInLibrary}>
          Ver en biblioteca
        </button>
      )}
    </div>
  );
}
