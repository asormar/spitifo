import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { createDeferred } from "./deferred.js";
import { bindSwipe } from "./swipe.js";

/* ---------------------------------------------------------------------------
   AVISO

   El aviso pasajero de la biblioteca y de "Ahora suena": un texto que se retira
   solo, con un boton opcional (Deshacer). La biblioteca lo pinta una vez en
   ListenProvider, fuera de las pantallas; "Ahora suena" pinta el suyo (el de la
   biblioteca queda debajo de el). Descubrir usa el de la biblioteca a traves de
   `useShow()`: asi el "Ocultado {name}. Deshacer" es el mismo toast y sobrevive
   a salir de Descubrir.

   Cada aviso tiene SU PROPIO temporizador y su propia ranura: uno nuevo nunca
   acorta el deshacer de otro. Se apilan (el mas nuevo abajo, cerca del
   pulgar). Con boton se ven MAX_ACTIONS como mucho: si hay mas, los dos mas
   nuevos y un resumen "y N mas" que deshace el resto. Los de solo texto: el mas
   nuevo siempre, aunque sea mas viejo que los de boton y la pila pase de
   MAX_VISIBLE; los anteriores, solo mientras quepan en MAX_VISIBLE.
   ------------------------------------------------------------------------- */

/* Solo la funcion `show`, estable: quien la usa (Descubrir) no se repinta cada
   vez que cambia la biblioteca o la cola, que es lo que pasaria con
   `useListen()`. */
const NoticeContext = createContext(null);

export const NoticeProvider = NoticeContext.Provider;

export const useShow = () => useContext(NoticeContext);

/* El aviso se retira solo; la salida dura --t-quick (180 ms). Con boton se
   deja mas tiempo: hay que poder leerlo y llegar a el. Un borrado (`commit`)
   tiene mas aun: en el telefono no hay papelera, y TalkBack tarda unos 3 s en
   leer "X borrada. Deshacer, boton" antes de que se pueda reaccionar. */
const NOTICE_MS = 1600;
const ACTION_MS = 5000;
const COMMIT_MS = 8000;
const NOTICE_LEAVE_MS = 180;
const MAX_VISIBLE = 2;
const MAX_ACTIONS = 3;

export const noticeWait = (action) =>
  action?.commit ? COMMIT_MS : action ? ACTION_MS : NOTICE_MS;

/* El de texto que ya no cabe se quita del todo: si volviera al liberarse un
   hueco, repetiria su entrada y aria-live lo leeria otra vez. `Math.max(1, …)`
   guarda siempre el de texto mas nuevo, haya los de boton que haya. */
function trimPlain(list) {
  const plain = list.filter((n) => !n.action);
  const room = Math.max(1, MAX_VISIBLE - (list.length - plain.length));
  const gone = plain.slice(0, -room);
  return list.filter((n) => !gone.includes(n));
}

/* Devuelve [nodo, show]. `show(text, { label, run, commit })`; la accion es
   opcional. `commit` (si la hay) corre al terminar la ventana SIN deshacer: es
   el borrado diferido. Deshacer lo cancela. Cerrar la app no desmonta nada, asi
   que dentro de la ventana no se borra. */
export function useNotice() {
  const [notices, setNotices] = useState([]);
  /* id -> [timeoutOut, timeoutGone]; id -> deferred (solo si tiene commit). */
  const timers = useRef(new Map());
  const deferreds = useRef(new Map());
  const seq = useRef(0);
  /* ids que han pasado por el resumen: si vuelven a la pila no son nuevos. */
  const tucked = useRef(new Set());

  const clearNoticeTimers = (id) => {
    (timers.current.get(id) || []).forEach(clearTimeout);
    timers.current.delete(id);
  };

  const remove = useCallback((id) => {
    clearNoticeTimers(id);
    deferreds.current.delete(id);
    setNotices((list) => list.filter((n) => n.id !== id));
  }, []);

  const show = useCallback((text, action) => {
    const id = ++seq.current;
    const wait = noticeWait(action);
    const born = Date.now();
    setNotices((list) => trimPlain([...list, { id, text, action, out: false, wait, born }]));
    timers.current.set(id, [
      setTimeout(() => setNotices((list) => list.map((n) => (n.id === id ? { ...n, out: true } : n))), wait),
      setTimeout(() => remove(id), wait + NOTICE_LEAVE_MS),
    ]);
    if (action?.commit) {
      const deferred = createDeferred(action.commit);
      deferreds.current.set(id, deferred);
      deferred.start(wait);
    }
  }, [remove]);

  useEffect(() => () => {
    timers.current.forEach((ts) => ts.forEach(clearTimeout));
    deferreds.current.forEach((d) => d.flush());
  }, []);

  const act = (n) => {
    /* Vencido y saliendo: su borrado ya salio, deshacer pintaria filas fantasma. */
    if (n.out) return;
    deferreds.current.get(n.id)?.cancel();
    deferreds.current.delete(n.id);
    n.action.run();
    remove(n.id);
  };

  /* Deslizar un aviso es "ya lo vi": su borrado pendiente (si lo hay) sale en
     el acto, no se deshace. Solo afecta a ESE aviso. */
  const dismissBySwipe = (n) => {
    deferreds.current.get(n.id)?.flush();
    deferreds.current.delete(n.id);
    remove(n.id);
  };

  /* Siempre montada: un aria-live solo anuncia lo que cambia dentro de una
     region que ya existia. Los dos avisos con boton mas nuevos no se desmontan
     (su barra se reiniciaria). Los agrupados conservan su temporizador y su
     borrado pendiente; solo dejan de pintarse. */
  const actions = notices.filter((n) => n.action);
  const older = actions.length > MAX_ACTIONS ? actions.slice(0, 1 - MAX_ACTIONS) : [];
  older.forEach((n) => tucked.current.add(n.id));
  /* El que ya vence no se deshace: su borrado ya salio. */
  const waiting = older.filter((n) => !n.out);
  const next = waiting
    .filter((n) => n.action.commit)
    .sort((a, b) => a.born + a.wait - (b.born + b.wait))[0];
  /* Del mas nuevo al mas viejo: asi cada cancion vuelve a la posicion que
     tenia al quitarla. */
  const undoOlder = () => [...waiting].reverse().forEach(act);

  const node = (
    <div className="lnotice" aria-live="polite">
      {/* Sin deslizar: un gesto borraria de golpe todo lo agrupado. */}
      {waiting.length > 0 && (
        <span key="more" className="ltoast">
          {`y ${waiting.length} más`}
          <button type="button" className="ltoast__act" onClick={undoOlder}>
            Deshacer
          </button>
          {next && <TimeBar key={next.id} n={next} />}
        </span>
      )}
      {notices.filter((n) => !older.includes(n)).map((n) => (
        <NoticeToast
          key={n.id}
          n={n}
          back={tucked.current.has(n.id)}
          onAct={() => act(n)}
          onSwipeDismiss={() => dismissBySwipe(n)}
        />
      ))}
    </div>
  );
  return [node, show];
}

/* Un toast de la pila: su propio nodo para que el swipe y el autoFocus del
   boton (al MONTAR, no al repintar) sean por aviso, no globales. `back`: vuelve
   del resumen, asi que ni se anuncia, ni repite la entrada, ni pide el foco. */
function NoticeToast({ n, back, onAct, onSwipeDismiss }) {
  const ref = useRef(null);
  /* El gesto se engancha una vez: volver a engancharlo en cada repintado
     cancelaba una salida en marcha y soltaba un arrastre a medias. */
  const dismiss = useRef(onSwipeDismiss);
  dismiss.current = onSwipeDismiss;
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    return bindSwipe(el, () => dismiss.current());
  }, []);

  return (
    <span
      ref={ref}
      className={cx("ltoast", n.out && "is-out")}
      aria-live={back ? "off" : undefined}
      /* Retraso negativo: la entrada nace terminada. La salida si se anima. */
      style={{ animationDelay: back && !n.out ? "-1s" : "" }}
    >
      {n.text}
      {n.action && (
        <button type="button" className="ltoast__act" autoFocus={!back} onClick={onAct}>
          {n.action.label}
        </button>
      )}
      {n.action?.commit && <TimeBar n={n} />}
    </span>
  );
}

/* La barra muestra el tiempo real que queda: nunca se reinicia por otro aviso,
   porque --dismiss es de ESTE, y si se monta tarde empieza por donde va (se
   calcula solo al montar: cambiarlo despues la haria saltar). */
function TimeBar({ n }) {
  const [elapsed] = useState(() => Date.now() - n.born);
  return (
    <span
      className="ltoast__bar"
      aria-hidden="true"
      style={{ "--dismiss": `${n.wait}ms`, animationDelay: `-${elapsed}ms` }}
    />
  );
}
