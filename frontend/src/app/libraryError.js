/* Texto y salida de un fallo de /api/library, para LibraryGate y la franja.
   Con la sesion de Drive caducada reintentar volveria a fallar: hay que
   reconectar (ADR 0002, seccion 8). */
export const libraryError = (code, onRetry, openSettings) =>
  code === "reconnect_required"
    ? {
        text: "Tu sesión de Google Drive ha caducado.",
        label: "Volver a conectar",
        run: () => openSettings("storage"),
      }
    : { text: "No se pudo cargar la biblioteca.", label: "Reintentar", run: onRetry };
