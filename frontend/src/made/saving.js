import { useSyncExternalStore } from "react";

/* Cuanto llevan los guardados en marcha (made/save.js): lo pinta StreamErrors.
   Con dos a la vez se suman; al terminar todo vuelve a cero. */
let state = { done: 0, total: 0 };
const listeners = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  if (state.done >= state.total) state = { done: 0, total: 0 };
  listeners.forEach((fn) => fn());
};
export const saving = {
  add: (n) => set({ total: state.total + n }),
  step: (n) => set({ done: state.done + n }),
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  getState: () => state,
};
export const useSaving = () => useSyncExternalStore(saving.subscribe, saving.getState);

