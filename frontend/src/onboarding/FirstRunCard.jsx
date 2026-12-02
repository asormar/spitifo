import { useNav } from "../app/useNav.js";
import { requestSearch } from "../download/searchRequest.js";
import { dismissFirstRun, FALLBACK_FOLDER } from "./firstRun.js";
import "./firstRun.css";

/* Tarjeta de bienvenida de Inicio. Se trae en su propio chunk solo cuando va a
   pintarse. La lista es una <ol> de verdad: los numeros los pone CSS, no texto.
   Cada paso tiene su propia accion: la tarjeta no solo explica, tambien hace. */
export default function FirstRunCard({ folder }) {
  const nav = useNav();
  const place = folder || FALLBACK_FOLDER;
  const steps = [
    {
      title: "Encuentra tu música",
      text: "«Música» busca en el catálogo y encuentra la canción completa. Si no está, te ofrece otras fuentes.",
      action: "Ir a Buscar",
      run: () => nav.goTab("search", { root: true }),
    },
    {
      title: "Toca y suena",
      text: "La canción empieza al momento. Con el corazón la guardas en tu biblioteca.",
      action: "Ver un ejemplo",
      /* Primero el pedido y luego el cambio de pantalla: Buscar lo toma al
         montarse o en cuanto se avisa. */
      run: () => {
        requestSearch("malamente");
        nav.goTab("search", { root: true });
      },
    },
    {
      title: "Descarga para escuchar sin conexión",
      text: `Canciones sueltas, discos enteros o la discografía de un artista. Todo queda en ${place}.`,
      action: "Cambiar carpeta",
      run: () => nav.openSettings("storage"),
    },
  ];
  return (
    <section className="fr" aria-labelledby="fr-title">
      <h2 id="fr-title" className="fr__t">
        Así funciona spitifo
      </h2>
      <ol className="fr__ol" role="list">
        {steps.map((step) => (
          <li key={step.title} className="fr__li">
            <b>{step.title}</b>
            <span>{step.text}</span>
            {step.action && (
              <button type="button" className="fr__act" onClick={step.run}>
                {step.action}
              </button>
            )}
          </li>
        ))}
      </ol>
      <p className="fr__map">
        <b>Inicio:</b> lo tuyo. <b>Buscar:</b> música nueva. <b>Biblioteca:</b> todo lo guardado.{" "}
        <b>Descubrir:</b> el mapa de géneros.
      </p>
      <div className="fr__f">
        <p>⋯ abre más acciones y «Volver» cierra un paso. El «?» de la barra te trae esta guía.</p>
        <button type="button" className="fr__btn" onClick={dismissFirstRun}>
          Entendido
        </button>
      </div>
    </section>
  );
}
