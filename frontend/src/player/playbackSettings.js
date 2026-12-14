import { localSetting } from "../shared/localSetting.js";
import { CROSSFADE_KEY, crossfade, secondsToStep, skipSilence, stepToSeconds } from "../settings/playbackSettings.js";

/* ---------------------------------------------------------------------------
   AJUSTE DE REPRODUCCION: CROSSFADE

   La vista del motor sobre el MISMO ajuste que pinta Ajustes
   (settings/playbackSettings.js): una sola instancia, asi un cambio en Ajustes
   llega al motor sin recargar. Aqui se habla en segundos, 0 = desactivado
   (default), 0,5-2 s de medio en medio segundo; Ajustes guarda pasos del
   control.
   ------------------------------------------------------------------------- */

export { CROSSFADE_KEY };
export const CROSSFADE_MIN_S = 0.5;
export const CROSSFADE_MAX_S = 2;

export function normalizeCrossfade(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(CROSSFADE_MAX_S, Math.max(CROSSFADE_MIN_S, Math.round(n * 2) / 2));
}

export const getCrossfade = () => stepToSeconds(crossfade.get());
export const setCrossfade = (seconds) => {
  const next = normalizeCrossfade(seconds);
  crossfade.set(secondsToStep(next));
  return next;
};
export const subscribeCrossfade = (fn) => crossfade.subscribe(() => fn(getCrossfade()));

export const getSkipSilence = () => skipSilence.get();
export const subscribeSkipSilence = (fn) => skipSilence.subscribe(() => fn(getSkipSilence()));

/* Volumen y silencio de la ultima vez, { volume, muted }, o null. En Android
   manda el volumen del telefono y no hay deslizador con el que volver: ni se
   lee ni se guarda. */
const VOLUME_KEY = "spitifo:volume";
export const readVolume = (raw) => {
  const v = JSON.parse(raw);
  return Number.isFinite(v?.volume) && v.volume >= 0 && v.volume <= 1
    ? { volume: v.volume, muted: v.muted === true }
    : null;
};
export const volumeStore = globalThis.window?.SpitifoAndroid
  ? null
  : localSetting(VOLUME_KEY, null, {
      read: () => readVolume(localStorage.getItem(VOLUME_KEY)),
      write: JSON.stringify,
    });

export const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Con movimiento reducido no hay transicion, solo el cambio limpio. */
export const effectiveCrossfade = (value = getCrossfade(), reduce = prefersReducedMotion()) =>
  reduce ? 0 : normalizeCrossfade(value);
