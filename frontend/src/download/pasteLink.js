import { isYouTubeUrl } from "./constants.js";
import { createStore, searchDraft } from "./searchDraft.js";

/* ---------------------------------------------------------------------------
   EL ENLACE RECIEN PEGADO

   Lo anota el campo en el que se pega (el de Buscar o la barra de PC) y lo
   confirma PasteNote dentro de Buscar. El pegado no se cancela: lo hace el
   campo, y asi se puede deshacer. Se olvida cuando el campo deja de ser ese
   enlace; buscar (useSearchRun) y salir de Buscar (PasteNote) tambien.
   ------------------------------------------------------------------------- */

export const pastedLink = createStore("");

searchDraft.subscribe(() => {
  if (searchDraft.get().trim() !== pastedLink.get()) pastedLink.set("");
});

/* Solo cuenta un enlace y nada mas: es lo que Enter trata como tal. */
export function notePaste(e) {
  const text = (e.clipboardData?.getData("text") || "").trim();
  if (!isYouTubeUrl(text)) return false;
  pastedLink.set(text);
  return true;
}
