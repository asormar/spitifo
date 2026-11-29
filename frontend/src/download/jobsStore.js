import { useSyncExternalStore } from "react";
import { isTerminal } from "./api.js";
import { JOB_DISMISS_MS } from "./constants.js";

/* ---------------------------------------------------------------------------
   DESCARGAS EN CURSO

   Un almacen externo (como engine.js y playlists.js): clave -> job. Vive fuera
   de Buscar porque el sondeo sigue aunque la pantalla este oculta y el aviso
   de progreso (ProgressStack, o la lista del menu lateral en PC) lo pinta el
   shell, no la pantalla.

   Un job terminal (done/cancelled/timeout/gone) se retira solo a los
   `dismissMs`. Uno en error se queda (la fila sigue fallida) y a ese plazo solo
   se marca `cardGone`: su tarjeta de progreso sale del DOM.
   Cada job tiene SU temporizador, creado una sola vez cuando pasa a terminal:
   el de la primera descarga no puede borrar el aviso de la segunda. Si la
   misma cancion se vuelve a bajar antes de que venza, el job ya no es
   terminal: se cancela el temporizador y el nuevo final cuenta sus propios
   segundos.

   No toca window ni document: se importa en Node para los tests.
   ------------------------------------------------------------------------- */

export function createJobsStore(dismissMs = JOB_DISMISS_MS) {
  let jobs = {};
  const listeners = new Set();
  const timers = new Map();

  const emit = () => listeners.forEach((fn) => fn());

  /* Vence el plazo de un job terminado. El error no se borra: solo su tarjeta. */
  const expire = (key) => {
    if (jobs[key]?.status !== "error") return drop(key);
    timers.delete(key);
    jobs = { ...jobs, [key]: { ...jobs[key], cardGone: true } };
    emit();
  };

  const drop = (key) => {
    timers.delete(key);
    if (!isTerminal(jobs[key])) return;
    const next = { ...jobs };
    delete next[key];
    jobs = next;
    emit();
  };

  /* Actualiza UN job sin tocar los demas. Un error NO se retira solo: la fila
     se queda fallida (con su motivo y su reintento) hasta un reintento o un
     descarte explicito. */
  const setJobFor = (key, patch) => {
    const failed = jobs[key]?.status === "error";
    const job = { ...jobs[key], ...patch, key };
    if (job.status !== "error") delete job.cardGone;
    jobs = { ...jobs, [key]: job };
    /* Entrar o salir de error estrena plazo, igual que volver a estar en curso. */
    if (!isTerminal(job) || failed !== (job.status === "error")) {
      clearTimeout(timers.get(key));
      timers.delete(key);
    }
    if (isTerminal(job) && !job.cardGone && !timers.has(key)) {
      timers.set(key, setTimeout(() => expire(key), dismissMs));
    }
    emit();
  };

  /* Descarte explicito de una fila fallida: la saca del almacen sin esperar. */
  const dismiss = (key) => {
    if (jobs[key]?.status !== "error") return;
    clearTimeout(timers.get(key));
    timers.delete(key);
    drop(key);
  };

  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  return { subscribe, getJobs: () => jobs, setJobFor, dismiss };
}

export const jobsStore = createJobsStore();

/* El mapa clave -> job; cambia de identidad solo cuando cambia un job. */
export const useJobs = () => useSyncExternalStore(jobsStore.subscribe, jobsStore.getJobs);

/* Un solo job: setJobFor solo reemplaza el objeto del job tocado, asi que el
   sondeo de 700 ms vuelve a pintar UNA fila y no todas. */
export const useJob = (key) =>
  useSyncExternalStore(jobsStore.subscribe, () => jobsStore.getJobs()[key]);

/* Lo que publica el espejo de la cola en jobsStore. */
export const setJobFor = jobsStore.setJobFor;
/* Descarte explicito de una fila fallida (el motivo deja de verse). */
export const dismissJob = jobsStore.dismiss;
