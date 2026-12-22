import { libraryError } from "../app/libraryError.js";
import { useNav } from "../app/useNav.js";
import { EMPTY_LIBRARY } from "./library.js";
import { useListen } from "./ListenProvider.jsx";
import StarterStep from "./StarterStep.jsx";
import ImportPromo from "../import/ImportPromo.jsx";
import { Icon } from "./icons.jsx";

/* ---------------------------------------------------------------------------
   ESTADOS DE LA BIBLIOTECA

   Inicio y Tu biblioteca dependen de la misma lista de archivos: mientras llega
   se pintan esqueletos, si falla se ofrece reintentar (o reconectar Drive) y si
   esta vacia se manda a Buscar. Solo con la biblioteca lista se pinta el
   contenido.
   ------------------------------------------------------------------------- */

/* Filas de esqueleto mientras llega la biblioteca. */
export const skeleton = (n) =>
  Array.from({ length: n }, (_, i) => (
    <div key={i} className="lskel skel skel--pulse" style={{ "--i": i }} aria-hidden="true">
      <span className="art" />
      <span className="lskel__t" />
    </div>
  ));

/* `loading`: el esqueleto con la forma de la pantalla que espera (Inicio pasa
   el suyo); sin el, filas de lista como en Tu biblioteca. */
export default function LibraryGate({ ready, error, errorCode, onRetry, folder, loading, emptyView, children }) {
  const nav = useNav();
  const { model } = useListen();

  if (!ready) {
    if (!error) {
      return (
        loading || (
          <div className="lpanel" aria-busy="true">
            {skeleton(8)}
          </div>
        )
      );
    }
    /* Reconectar si caduco la sesion de Drive, reintentar si no. */
    const fail = libraryError(errorCode, onRetry, nav.openSettings);
    return (
      <p className="lnote" role="alert">
        {fail.text}
        <br />
        <button type="button" className="vf" onClick={fail.run}>
          {fail.label}
        </button>
      </p>
    );
  }

  /* Las guardadas viven en entries (van sin archivo), pero por si el registro
     llega antes que la biblioteca tambien se mira directamente. */
  if (!model.entries.length && !model.savedById?.size && !model.lists.length) {
    /* Inicio lleva su propia vista de invitacion (la Mezcla sigue visible y
       deshabilitada). Tu biblioteca dice que esta vacia, lleva a Buscar (F9)
       y da el primer paso que suena ya. */
    if (emptyView) return emptyView;
    /* Solo artistas seguidos (importados): Tu biblioteca los ensena. */
    if (model.index?.artists.length) return children;
    return (
      <>
        <ImportPromo songs={0} />
        <div className="lempty">
          <p>{EMPTY_LIBRARY}</p>
          <button type="button" className="btn btn--acc" onClick={() => nav.goTab("search", { root: true })}>
            <Icon name="MagnifyingGlass" size="md" />
            Buscar música
          </button>
        </div>
        <StarterStep />
      </>
    );
  }

  return children;
}
