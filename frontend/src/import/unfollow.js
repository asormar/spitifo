import { imports } from "./importStore.js";

/* La opcion del menu de un artista que se sigue. */
export const UNFOLLOW_TEXT = "Dejar de seguir";

/* Deja de seguir a un artista con «Deshacer»: no se escribe hasta que el aviso
   se va, como al borrar. */
export function unfollowArtist(name, show, store = imports) {
  const { undo, commit } = store.unfollow(name);
  show(`Ya no sigues a ${name}`, {
    label: "Deshacer",
    run: undo,
    commit: async () => {
      if (!(await commit())) show(`No se pudo dejar de seguir a ${name}. Inténtalo otra vez.`);
    },
  });
}
