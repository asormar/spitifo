import { API, JSON_HEADERS } from "../shared/api.js";

/* ---------------------------------------------------------------------------
   PUERTA A LA INSTALACION (T100)

   Lo unico que toca la instalacion de una version nueva. Android la hace en
   Kotlin (`SpitifoAndroid.installUpdate`) y publica el progreso con el evento
   `spitifo:update`; Windows la hace el backend (POST /api/update/install) y el
   progreso se lee de GET /api/update/status, que aqui se convierte en ese
   mismo evento. detail = {phase, progress, error?}.
   ------------------------------------------------------------------------- */

export const EVENT = "spitifo:update";
const POLL_MS = 500;

const emit = (detail) => window.dispatchEvent(new CustomEvent(EVENT, { detail }));

export async function install(info) {
  const android = window.SpitifoAndroid;
  if (android?.installUpdate) {
    android.installUpdate(info.asset.url, info.asset.sha256, info.latest);
    return;
  }
  try {
    const res = await fetch(`${API}/update/install`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ version: info.latest }),
    });
    if (!res.ok) throw new Error(res.status);
  } catch {
    emit({ phase: "error", progress: 0, error: "other" });
    return;
  }
  poll();
}

/* Hasta un error o hasta que el backend deja de contestar: al instalar, la app
   se cierra con el y eso no es un fallo que haya que pintar. */
async function poll() {
  let detail;
  try {
    detail = await (await fetch(`${API}/update/status`)).json();
  } catch {
    return;
  }
  if (detail?.phase) emit(detail);
  if (detail?.phase !== "error") setTimeout(poll, POLL_MS);
}
