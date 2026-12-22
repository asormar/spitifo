import { useNav } from "../app/useNav.js";
import { useImports } from "./importStore.js";
import { importPromoHidden, showPromo } from "./importPrefs.js";
import ImportStrip from "./ImportStrip.jsx";
import { PromoIcon as Icon } from "./promoIcon.jsx";
import "./importStrip.css";

/* ---------------------------------------------------------------------------
   «¿VIENES DE OTRA APP?» EN TU BIBLIOTECA (T115)

   Arriba de Tu biblioteca: la línea «Completando N de M…» mientras se
   completa una importación y, con poca música (menos de 50 canciones), sin
   importaciones y sin haber dicho «Ahora no», una tarjeta que lleva a Ajustes,
   donde vive la pantalla de traer música.
   ------------------------------------------------------------------------- */

export default function ImportPromo({ songs = 0 }) {
  const nav = useNav();
  const { batches, ready } = useImports();
  const [hidden, hide] = importPromoHidden.use();
  const open = (focus) => nav?.openSettings?.(typeof focus === "string" ? `import:${focus}` : "import");
  const promo = ready && showPromo({ songs, batches, hidden });
  return (
    <>
      <ImportStrip onOpen={open} />
      {promo && (
        <section className="ipromo" aria-labelledby="ipromo-t">
          <span className="ipromo__ic" aria-hidden="true"><Icon name="DownloadSimple" size="lg" /></span>
          <div className="ipromo__tx">
            <b id="ipromo-t">¿Vienes de otra app?</b>
            <p>
              Trae tus me gusta, tus listas, tus álbumes y tus artistas desde Spotify, YouTube Music, Apple
              Music y otras. No hace falta tu contraseña.
            </p>
            <div className="ipromo__acts">
              <button type="button" className="ipromo__btn ipromo__btn--acc" onClick={() => open()}
                onPointerEnter={() => import("./ImportFlow.jsx")}>
                Traer mi música
              </button>
              <button type="button" className="ipromo__btn" onClick={() => hide(true)}>Ahora no</button>
            </div>
          </div>
        </section>
      )}
    </>
  );
}
