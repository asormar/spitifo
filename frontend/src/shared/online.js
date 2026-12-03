import { useSyncExternalStore } from "react";

/* ---------------------------------------------------------------------------
   SENAL DE RED COMPARTIDA

   navigator.onLine mas los eventos online/offline. Un solo store para toda la
   app: volver a conectarse repinta las filas sin recargar. No toca window en
   Node, asi que se puede importar en las pruebas.

   X60: en Windows con adaptadores virtuales (WSL, Hyper-V) navigator.onLine
   sigue en true sin internet. Por eso, tras un fallo que puede ser de red,
   netFail() pregunta al backend (/api/net, que intenta llegar a iTunes). Si
   dice offline, manda sobre navigator.onLine hasta que vuelva a decir online:
   mientras tanto se pregunta cada 15 s, al volver a primer plano y con el
   evento `online`. Con la red bien no se pregunta nada.
   ------------------------------------------------------------------------- */

const subs = new Set();
let bound = false;
let down = false; /* el backend dijo que no llega a internet */
let probe = null; /* el chequeo en vuelo: uno solo a la vez */
let timer;

const nav = () =>
  typeof navigator === "undefined" || navigator.onLine !== false;
const current = () => nav() && !down;

/* Para codigo sin React (fetchErr, useSearchRun): la misma senal que
   useOnline(), leida una vez, sin suscribirse. */
export const isOnline = current;

const notify = () => subs.forEach((fn) => fn());

/* Un fallo que puede ser falta de red. Devuelve la promesa del chequeo (true
   si hay red) o nada si no hace falta preguntar. Si el propio backend no
   contesta no se sabe nada de internet: se deja como estaba (online). */
export function netFail() {
  if (probe || !nav()) return probe;
  return (probe = fetch("/api/net")
    .then((r) => r.json())
    .then((d) => d.online !== false, () => true)
    .then((ok) => {
      probe = null;
      if (down === ok) {
        down = !ok;
        clearInterval(timer);
        const m = down ? "addEventListener" : "removeEventListener";
        if (down) timer = setInterval(netFail, 15000);
        /* Solo se llega aqui tras un fetch: hay window. visibilitychange sale
           del document y sube hasta window. */
        window[m]("online", netFail);
        window[m]("visibilitychange", netFail);
        notify();
      }
      return ok;
    }));
}

export function subscribe(fn) {
  if (typeof window === "undefined") return () => {};
  if (!bound) {
    window.addEventListener("online", notify);
    window.addEventListener("offline", notify);
    bound = true;
  }
  subs.add(fn);
  return () => {
    subs.delete(fn);
    if (!subs.size) {
      window.removeEventListener("online", notify);
      window.removeEventListener("offline", notify);
      bound = false;
    }
  };
}

export const useOnline = () =>
  useSyncExternalStore(subscribe, current, () => true);
