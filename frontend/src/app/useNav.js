import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  HISTORY_MARK,
  TABS,
  depthOf,
  isNpEntry,
  modeDirection,
  pageOf,
  pageToken,
  pagesOf,
  readRoute,
  readView,
  replaceTop,
  screenTop,
  stackAfterPop,
  stackAt,
  forgetPage,
  switchTab,
  viewKey,
  withStack,
  writeRoute,
} from "./navigation.js";
import { reducedMotion } from "../shared/motion.js";
import { swapScreens } from "./screenSwap.js";

/* ---------------------------------------------------------------------------
   NAVEGACION

   Un solo controlador del historial para las cuatro pestanas, Ajustes y las
   paginas apiladas (album, artista, "Ver todo"...). Cada pestana tiene SU pila
   en un Map: cambiar de pestana no borra la que dejaste (goTab solo cambia
   cual está activa) y cada pagina conserva su clave de scroll. Ajustes es una
   pagina mas de la pila activa.

   Historial = la entrada de la raiz + una entrada por pagina abierta en la
   pestana activa, siempre. Al cambiar de pestana se deshacen las entradas de
   la que dejas y `layEntries` crea las de la pila que se restaura (igual al
   arrancar con ?page=): sin ellas, atras no tiene a donde ir, no llega ningun
   popstate y la cola de acciones se queda esperando. Una pestana en su raiz no
   anade entradas: el atras de Android ahi sale de la app. Cada entrada de
   pagina lleva en su estado cuantas paginas habia al crearla (HISTORY_MARK):
   un popstate que la propia pantalla no pidio (atras del navegador o de
   Android) se resuelve con esa cifra. El navegador no deja borrar las
   entradas de adelante: si se aterriza en una que ya no tiene pagina (o en la
   de un "Ahora suena" cerrado) se retrocede hasta la que corresponde.

   La URL es un espejo de solo lectura de la pagina visible (?view= y ?page=):
   cada open/replace/pop la reescribe, sin anadir entradas nuevas. Al arrancar
   se replaya sobre la pila antes del primer pintado.

   La pantalla manda y el historial la sigue: primero se pinta, despues se
   deshacen las entradas con history.go(-n). Mientras ese retroceso esta en
   vuelo (`flight`), las demas acciones esperan en `deferred`: dos go()
   seguidos saldrian de la app. Si el popstate no llega en RESCUE_MS (con una
   segunda espera si el temporizador salta tarde: el hilo estaba ocupado y
   puede estar ya en cola), se da por perdido: se corre lo pendiente sin pedir
   mas retrocesos y se vacia la cola. Uno que llegue despues se trata como
   cualquier atras, salvo que no devuelve a la pestana que se dejo (`strayed`,
   que dura hasta el primer popstate sin pedir).

   "Ahora suena" tiene su propia entrada ({ spitifo: "np" }) y la lleva App: el
   oyente de popstate de aqui va ANTES que el suyo. Esa entrada lleva la
   profundidad de la pila al abrirse; al volver a ella se recorta aqui, para
   que el menu que hubiera encima no se quede colgado. Una recarga arranca
   con la vista cerrada, asi que su entrada se retira.
   ------------------------------------------------------------------------- */

export const NavContext = createContext(null);
export const useNav = () => useContext(NavContext);

const TAB_SET = new Set(TABS);

/* El plazo se arma antes de pintar la pantalla nueva: tiene que sobrar para
   un pintado lento. */
const RESCUE_MS = 1000;
/* Con mas retraso que este, el temporizador no salto a su hora. */
const LATE_MS = 50;

const settingsPage = (focus = null) => ({ type: "settings", focus });
const top = (stack) => stack[stack.length - 1];
const activeIdOf = (nav) => (screenTop(nav.stack)?.type === "settings" ? "settings" : nav.tab);
const withVisit = (visited, id) => (visited.has(id) ? visited : new Set(visited).add(id));
/* `visited` monta las pantallas: una pestana que no este en el no se pinta. */
const visitTab = (state) => ({ ...state, visited: withVisit(state.visited, state.tab) });

/* La pila activa y el Map van siempre juntos: `withStack` y `switchTab`
   (navigation.js) son las unicas que los mueven. */

/* Direccion canonica del estado que se va a pintar. Las hojas no cambian la
   ruta: pageOf salta todo lo que no sea una pagina. */
const routeFor = (state) => {
  const stack = state.stack ?? stackAt(state, state.tab);
  return (
    writeRoute(window.location.search, {
      tab: state.tab,
      settings: screenTop(stack)?.type === "settings",
      page: pageOf(stack),
    }) || window.location.pathname
  );
};

/* Espejo: sustituye la entrada actual sin crear una nueva. Se pasa el estado
   explicito porque window.history.state puede ser el de "Ahora suena". */
const mirror = (state, histState = window.history.state) =>
  window.history.replaceState(histState, "", routeFor(state));

/* La entrada actual pasa a ser la raiz de la pestana y cada pagina de su pila
   empuja la suya encima. */
const layEntries = (state) => {
  const at = (depth) => routeFor({ ...state, stack: state.stack.slice(0, depth) });
  window.history.replaceState(null, "", at(0));
  state.stack.forEach((_, i) => {
    window.history.pushState({ [HISTORY_MARK]: i + 1 }, "", at(i + 1));
  });
};

export default function useNavController({ leaveNp, warm, onNavigate } = {}) {
  const [nav, setNav] = useState(() => {
    const boot = readRoute(window.location.search);
    const stacks = new Map(TABS.map((t) => [t, []]));
    const stack = boot.page ? [boot.page] : [];
    if (boot.settings) stack.push(settingsPage());
    stacks.set(boot.tab, stack);
    return {
      tab: boot.tab,
      stack,
      stacks,
      visited: new Set(boot.settings ? [boot.tab, "settings"] : [boot.tab]),
    };
  });
  /* El estado logico: se actualiza al pedir el cambio, aunque la View
     Transition pinte un cuadro despues. */
  const ref = useRef(nav);
  const hooks = useRef({ leaveNp, warm, onNavigate });
  hooks.current = { leaveNp, warm, onNavigate };
  const scrolls = useRef(new Map());
  /* El retroceso propio en vuelo: { then, timer }, o null. */
  const flight = useRef(null);
  /* Se dio un popstate por perdido y aun puede llegar. */
  const strayed = useRef(false);
  const deferred = useRef([]);

  const actions = useMemo(() => {
    const remember = () => {
      scrolls.current.set(viewKey(ref.current.tab, ref.current.stack), window.scrollY);
    };

    /* Las claves de scroll son por pagina, no por pestaña: sobreviven a un
       cambio de pestana y a las hojas que se abren encima. */

    /* `swap` (0 o -1/1): cambio de pantalla animado; sin ella, las paginas se
       apilan sin transicion, como siempre. */
    const commit = (next, swap) => {
      hooks.current.onNavigate?.();
      ref.current = next;
      const update = () => setNav(next);
      if (swap === undefined) update();
      else swapScreens(update, swap);
    };

    /* Lo mismo, animado solo si cambia la pantalla visible (pestana o
       Ajustes); dentro de la misma, las paginas no llevan transicion. */
    const commitScreen = (next) => {
      const from = activeIdOf(ref.current);
      const to = activeIdOf(next);
      commit(next, from === to ? undefined : modeDirection(from, to));
    };

    const act = (fn) => {
      if (flight.current) deferred.current.push(fn);
      else fn();
    };

    /* Cierra el retroceso en vuelo (`lost`: sin popstate) y corre lo que
       esperaba. */
    const land = (lost) => {
      const { then, timer } = flight.current;
      clearTimeout(timer);
      flight.current = null;
      if (lost) strayed.current = true;
      then?.(lost);
      const queued = deferred.current;
      deferred.current = [];
      queued.forEach(act);
    };

    /* El temporizador de rescate del retroceso en vuelo. Si salta tarde y le
       queda un reintento, espera otro plazo. */
    const rescueTimer = (retry) => {
      const due = performance.now() + RESCUE_MS;
      return setTimeout(() => {
        if (retry && performance.now() - due > LATE_MS) flight.current.timer = rescueTimer(false);
        else land(true);
      }, RESCUE_MS);
    };

    /* Baja `n` entradas del historial y corre `then` cuando ya estan abajo, o
       con `lost` si el popstate no llega. */
    const unwind = (n, then) => {
      if (n < 1) {
        then?.();
        return;
      }
      flight.current = { then, timer: rescueTimer(true) };
      window.history.go(-n);
    };

    /* La entrada actual pasa a decir las paginas que hay a la vista: si no se
       pudo bajar de ella, su marca es la vieja. */
    const restamp = (state) => {
      const depth = state.stack.length;
      mirror(state, depth ? { [HISTORY_MARK]: depth } : null);
    };

    const open = (view) =>
      act(() => {
        if (view.type === "settings") {
          openSettings(view.focus);
          return;
        }
        const cur = ref.current;
        remember();
        const next = withStack(cur, [...cur.stack, view]);
        /* Una pagina nueva empieza por arriba; la marca de busqueda comparte
           clave con la raiz y no la pisa. */
        const key = viewKey(next.tab, next.stack);
        if (key !== viewKey(cur.tab, cur.stack)) scrolls.current.delete(key);
        window.history.pushState({ [HISTORY_MARK]: next.stack.length }, "", routeFor(next));
        commit(next);
      });

    /* Quita `n` paginas de arriba de una vez (borrar una lista desde su menu
       cierra el menu y la pagina). Un solo go(-n): un solo popstate. */
    const pop = (n = 1) =>
      act(() => {
        const cur = ref.current;
        const k = Math.min(n, cur.stack.length);
        if (k < 1) return;
        remember();
        const next = withStack(cur, cur.stack.slice(0, cur.stack.length - k));
        commitScreen(next);
        unwind(k, (lost) => (lost ? restamp(next) : mirror(next)));
      });

    /* Algo borrado: sale de todas las pilas. Si estaba debajo en la activa, sus
       entradas del historial se rehacen; si no, no cambia nada a la vista. */
    const forget = (page) =>
      act(() => {
        const cur = ref.current;
        const next = forgetPage(cur, page);
        if (next.stack === cur.stack) {
          ref.current = next;
          setNav(next);
          return;
        }
        /* Como goTo: con Ahora suena abierto, primero se cierra su entrada. */
        if (hooks.current.leaveNp?.(() => forget(page))) return;
        remember();
        commitScreen(next);
        unwind(cur.stack.length, (lost) => (lost ? restamp(next) : layEntries(next)));
      });

    /* Sin argumentos porque se cablea como onClick. */
    const back = () => pop(1);

    /* Cambia la entrada de arriba por otra sin dejar entrada nueva en el
       historial (un menu que pasa a la hoja de listas, o a una pagina): atras
       sigue quitando una sola. Recuerda el scroll como `open`. */
    const replace = (view) =>
      act(() => {
        const cur = ref.current;
        if (!cur.stack.length || view.type === "settings") {
          open(view);
          return;
        }
        remember();
        const next = withStack(cur, replaceTop(cur.stack, view));
        const key = viewKey(next.tab, next.stack);
        if (key !== viewKey(cur.tab, cur.stack)) scrolls.current.delete(key);
        window.history.replaceState({ [HISTORY_MARK]: next.stack.length }, "", routeFor(next));
        commit(next);
      });

    /* Salto real a otra pestana (contenido ajeno, por ejemplo el catalogo).
       Mantiene la pila de origen en el Map. En Buscar la pagina de destino se
       apila sobre las que ya tenia (sin sus hojas ni Ajustes, y sin repetirse);
       en las demas sustituye la pila. */
    const goTo = (t, view = null) =>
      act(() => {
        if (!TAB_SET.has(t)) return;
        if (t === "discover") hooks.current.warm?.(t);
        if (hooks.current.leaveNp?.(() => goTo(t, view))) return;
        const cur = ref.current;
        if (t === cur.tab && !view) return;
        remember();
        const stacks = new Map(cur.stacks).set(cur.tab, cur.stack);
        let stack = stacks.get(t) ?? [];
        if (view) {
          const below = t === "search" ? pagesOf(stack) : [];
          if (pageToken(below.at(-1)) === pageToken(view)) below.pop();
          stack = [...below, view];
        }
        stacks.set(t, stack);
        const next = { tab: t, stack, stacks, visited: withVisit(cur.visited, t) };
        if (view) scrolls.current.delete(viewKey(t, stack));
        commitScreen(next);
        unwind(cur.stack.length, () => layEntries(next));
      });

    /* Tocar la barra: solo cambia la pestana activa en el Map; la pila de la
       que dejas NO se borra. En la pestana en la que ya estas vuelve a su
       raiz: cierra Ajustes y las paginas; y si ya estaba en ella, sube al
       principio. Con `root` (el buscador de PC) la de
       destino se pinta ya en su raiz, en un solo cambio. */
    const goTab = (t, { root = false } = {}) =>
      act(() => {
        if (!TAB_SET.has(t)) return;
        if (t === "discover") hooks.current.warm?.(t);
        /* Como goTo: con Ahora suena abierto, primero se cierra su entrada. */
        if (hooks.current.leaveNp?.(() => goTab(t, { root }))) return;
        const cur = ref.current;
        if (t === cur.tab) {
          if (cur.stack.length) pop(cur.stack.length);
          else if (!root) window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
          return;
        }
        remember();
        const switched = visitTab(switchTab(cur, t));
        const next = root ? withStack(switched, []) : switched;
        commitScreen(next);
        unwind(cur.stack.length, () => layEntries(next));
      });

    const openSettings = (focus = null) =>
      act(() => {
        if (hooks.current.leaveNp?.(() => openSettings(focus))) return;
        const cur = ref.current;
        const on = top(cur.stack);
        if (on?.type === "settings") {
          /* Ya abierta: solo cambia a donde se lleva el foco. */
          if (on.focus !== focus) {
            commit(withStack(cur, [...cur.stack.slice(0, -1), settingsPage(focus)]));
          }
          return;
        }
        remember();
        /* `visited` monta la pantalla: sin "settings" no se pinta nada. */
        const next = {
          ...withStack(cur, [...cur.stack, settingsPage(focus)]),
          visited: withVisit(cur.visited, "settings"),
        };
        window.history.pushState({ [HISTORY_MARK]: next.stack.length }, "", routeFor(next));
        commitScreen(next);
      });

    /* La guia es una hoja: atras o cerrar dejan la pantalla como estaba. */
    const openGuide = () => open({ type: "guide" });

    const toggleSettings = () => {
      if (top(ref.current.stack)?.type === "settings") back();
      else openSettings(null);
    };

    /* Tras saltar entradas muertas: si debajo queda la de "Ahora suena",
       esa tambien lo esta (la vista se cerro al aterrizar fuera de ella). */
    const settle = (lost) => {
      if (lost) restamp(ref.current);
      else if (isNpEntry(window.history.state)) unwind(1, settle);
      else mirror(ref.current);
    };

    /* Arranque: cada pagina de la pila necesita su entrada. Si la profundidad
       ya coincide (una recarga) estan puestas; una vieja se descarta. */
    const align = (lost) => {
      const state = ref.current;
      /* Con `lost` la entrada actual sigue siendo la de "Ahora suena": se
         pisa aunque la profundidad coincida. */
      if (!lost && depthOf(window.history.state) === state.stack.length) return;
      if (state.stack.length) layEntries(state);
      else window.history.replaceState(null, "", window.location.href);
    };

    const boot = () => {
      if (isNpEntry(window.history.state)) unwind(1, align);
      else align();
    };

    /* Atras (o adelante) del navegador, y atras de Android. */
    const onPop = () => {
      if (flight.current) {
        land(false);
        return;
      }
      /* El tardio de un rescate, si llega, es el primero que nadie pidio. */
      const late = strayed.current;
      strayed.current = false;
      const cur = ref.current;
      const depth = depthOf(window.history.state);
      /* Cuantas entradas sobran por encima de la que corresponde a la pila. */
      const dead = depth - cur.stack.length + (isNpEntry(window.history.state) ? 1 : 0);
      /* La entrada de "Ahora suena" tampoco se salta: guarda la profundidad
         que tenia la pila al abrirse, asi que aterrizar en ella (tras cerrar
         un menu que estaba encima) recorta la pila y deja la vista abierta. */
      if (depth < cur.stack.length) {
        remember();
        const next = withStack(cur, stackAfterPop(cur.stack, window.history.state));
        commitScreen(next);
        mirror(next);
      } else if (dead > 0) {
        /* Un adelante a una pagina que ya no existe, o a un "Ahora suena" ya
           cerrado. */
        unwind(dead, settle);
      } else if (!cur.stack.length) {
        const view = readView(window.location.search);
        if (view.tab !== cur.tab && late) {
          /* El tardio de un cambio de pestana cae en la raiz de la vieja. */
          mirror(cur);
        } else if (view.tab !== cur.tab) {
          if (view.tab === "discover") hooks.current.warm?.(view.tab);
          remember();
          const next = visitTab(switchTab(cur, view.tab));
          commitScreen(next);
          if (next.stack.length) layEntries(next);
          else mirror(next);
        }
      }
    };

    return {
      open,
      back,
      pop,
      forget,
      replace,
      goTab,
      goTo,
      openSettings,
      openGuide,
      toggleSettings,
      getStack: () => ref.current.stack,
      /* La clave de la vista de ahora (viewKey): donde se abrio el panel. */
      getKey: () => viewKey(ref.current.tab, ref.current.stack),
      onPop,
      boot,
      scrolls,
    };
  }, []);

  /* Antes que el oyente de "Ahora suena" (App lo registra despues). */
  useEffect(() => {
    window.addEventListener("popstate", actions.onPop);
    return () => window.removeEventListener("popstate", actions.onPop);
  }, [actions]);

  /* Arranque: la ruta se replaya sobre la pila en el estado inicial (antes
     del primer pintado) y cada pagina recibe su entrada, con la raiz debajo
     para que Volver no salga de la app (`boot`). */
  useEffect(() => {
    /* El scroll lo recuerda cada vista (scrolls): sin esto el navegador lo
       devolvia al cerrar un menu que se cerro porque la pagina se movio. */
    window.history.scrollRestoration = "manual";
    actions.boot();
  }, []);

  /* Cada vista recuerda su scroll: volver la deja donde estaba. Va en layout
     effect y swapScreens lo corre dentro de flushSync, asi la foto de la View
     Transition ya sale con el scroll bueno. */
  const key = viewKey(nav.tab, nav.stack);
  const prevKey = useRef(key);
  useLayoutEffect(() => {
    if (prevKey.current === key) return;
    prevKey.current = key;
    window.scrollTo(0, actions.scrolls.current.get(key) ?? 0);
  }, [key, actions]);

  return useMemo(() => {
    const { scrolls: _scrolls, onPop: _onPop, boot: _boot, ...api } = actions;
    return {
      ...api,
      tab: nav.tab,
      stack: nav.stack,
      stacks: nav.stacks,
      visited: nav.visited,
      activeId: activeIdOf(nav),
      /* Ajustes abierto, con el destino que se pidio. */
      settings: screenTop(nav.stack)?.type === "settings" ? screenTop(nav.stack) : null,
      pageOf: (id) => pageOf(stackAt(nav, id)),
      stackOf: (id) => stackAt(nav, id),
    };
  }, [nav, actions]);
}
