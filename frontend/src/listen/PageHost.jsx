import { useListen } from "./ListenProvider.jsx";
import DetailPage from "./Detail.jsx";
import ArtistHub from "./ArtistHub.jsx";
import { AllPage, LibraryPage } from "./Pages.jsx";
import LazyMadePage from "../made/load.jsx";
import { viewKey } from "../app/navigation.js";
import "../shared/chips.css";
import "./home.css";
import "./pages.css";

/* ---------------------------------------------------------------------------
   PAGINA APILADA

   Pinta la pagina de arriba de la pila de la pestana activa: "Ver todo",
   Todas tus canciones (desde Tu biblioteca, Inicio o "Ver mas" de Buscar) y la
   ficha de un album, un artista o una lista. Lo monta la pantalla duena de la
   pila (Inicio, Tu biblioteca o Buscar) en lugar de su raiz; `results` son los
   resultados de la busqueda de Tu biblioteca, para sus paginas "Ver todo".
   Va en su propio chunk (pageLoader.jsx): el primer arranque no lo carga.
   ------------------------------------------------------------------------- */

/* Las paginas de "Ver todo" de resultados solo existen con consulta; sin ella
   (la busqueda ya se cerro) no hay nada que listar. */
const EMPTY_RESULTS = { songs: [], artists: [], albums: [], lists: [] };

export default function PageHost({ view, tab, active, results }) {
  const { ctx, model } = useListen();

  const key = viewKey(tab, [view]);
  /* Las listas hechas para ti van en su chunk. */
  if (view.type === "made" || view.type === "release" || view.type === "genre") {
    return <LazyMadePage view={view} tab={tab} active={active} />;
  }
  const common = {
    index: model.index,
    byKey: model.byKey,
    savedById: model.savedById,
    lists: model.lists,
    listsReady: model.listsReady,
    active,
    ctx,
  };

  let page;
  if (view.type === "all") {
    page = <AllPage key={key} view={view} r={results || EMPTY_RESULTS} {...common} />;
  } else if (view.type === "library") {
    page = (
      <LibraryPage
        key={key}
        view={view}
        index={model.index}
        storage={model.storage}
        check={model.check}
        active={active}
        ctx={ctx}
      />
    );
  } else if (view.type === "artist") {
    /* El artista es la pagina del catalogo con lo tuyo dentro; su ficha de
       la biblioteca solo queda cuando el catalogo no lo tiene. */
    const detail = <DetailPage view={view} storage={model.storage} {...common} />;
    page = (
      <ArtistHub
        key={key}
        view={view}
        active={active}
        group={model.index.artists.find((a) => a.id === view.id)}
        fallback={detail}
      />
    );
  } else {
    page = <DetailPage key={key} view={view} storage={model.storage} {...common} />;
  }
  return (
    <section className="listen" aria-label="Biblioteca">
      {page}
    </section>
  );
}
