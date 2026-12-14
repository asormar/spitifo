import { useNav } from "../app/useNav.js";
import { requestSearch } from "../download/searchRequest.js";
import Sheet, { SheetBar } from "../shared/Sheet.jsx";
import { dismissFirstRun, FALLBACK_FOLDER, folderLabel } from "./firstRun.js";
import "./firstRun.css";

const TITLE = "Así funciona spitifo";

/* Los pasos, el mapa de pestanas y el pie: los mismos en la tarjeta de
   bienvenida de Inicio y en la guia que abre el «?». La lista es una <ol> de verdad: los numeros los pone CSS, no texto.
   Cada paso tiene su propia accion: la tarjeta no solo explica, tambien hace. */
function Steps({ folder, onDone, leave }) {
  const nav = useNav();
  const place = folder || FALLBACK_FOLDER;
  const steps = [
    {
      title: "Encuentra tu música",
      text: "«Buscar» mira en el catálogo y encuentra la canción completa. Si no está, te ofrece otras fuentes.",
      action: "Ir a Buscar",
      run: () => nav.goTab("search", { root: true }),
    },
    {
      title: "Toca y suena",
      text: "La canción empieza al momento. Con el corazón la guardas en tu biblioteca.",
      action: "Buscar «Malamente» de ROSALÍA",
      /* Primero el pedido y luego el cambio de pantalla: Buscar lo toma al
         montarse o en cuanto se avisa. */
      run: () => {
        requestSearch("rosalía malamente");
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
    <>
      <ol className="fr__ol" role="list">
        {steps.map((step) => (
          <li key={step.title} className="fr__li">
            <b>{step.title}</b>
            <span>{step.text}</span>
            {step.action && (
              <button type="button" className="fr__act" onClick={() => {
                leave?.();
                step.run();
              }}>
                {step.action}
              </button>
            )}
          </li>
        ))}
      </ol>
      <p className="fr__map">
        <b>Inicio:</b> lo tuyo. <b>Buscar:</b> música nueva. <b>Tu biblioteca:</b> todo lo guardado.{" "}
        <b>Descubrir:</b> el mapa de géneros.
      </p>
      <div className="fr__f">
        <p>⋯ abre más acciones y «Volver» cierra un paso. El «?» abre esta guía.</p>
        <button type="button" className="fr__btn" onClick={onDone}>
          Entendido
        </button>
      </div>
    </>
  );
}

/* Tarjeta de bienvenida de Inicio. Se trae en su propio chunk solo cuando va a
   pintarse. */
export default function FirstRunCard({ folder }) {
  return (
    <section className="fr" aria-labelledby="fr-title">
      <h2 id="fr-title" className="fr__t">
        {TITLE}
      </h2>
      <Steps folder={folder} onDone={dismissFirstRun} />
    </section>
  );
}

/* La guia, sobre la pantalla en la que estabas. Un paso que lleva a otro sitio
   la cierra antes: no puede quedarse en la pila de la pestana que dejas. */
export function GuideSheet({ path, onClose }) {
  return (
    <Sheet title={TITLE} onClose={onClose}>
      <SheetBar title={TITLE} onClose={onClose} />
      <div className="fr-guide">
        <Steps folder={folderLabel(path)} onDone={onClose} leave={onClose} />
      </div>
    </Sheet>
  );
}
