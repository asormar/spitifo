import StreamErrors from "../player/StreamErrors.jsx";
import PanelDivider from "./PanelDivider.jsx";
import BulkBar from "./BulkBar.jsx";
import UpdateCard from "../update/UpdateCard.jsx";

/* ---------------------------------------------------------------------------
   LO DEL SHELL QUE NO PINTA EN EL PRIMER CUADRO (R65)

   Fuera del chunk de entrada y en el mismo chunk que el <video>, que ya se
   pide al montar el shell: asi no suma un chunk mas (cada uno cuesta cabecera,
   import y una entrada en el mapa de dependencias). Nada de esto se ve al
   arrancar: el aviso de streaming solo existe con un fallo, el asa del panel
   es transparente hasta el hover, la barra de seleccion monta cerrada (oculta)
   y el aviso de version nueva pregunta pasados unos segundos.
   Mismo orden en el DOM que cuando App los pintaba directamente.

   La hoja de atajos («?») no viene aqui: es la que mantiene `shared/Sheet.jsx`
   en la entrada, y lo comparten 15 chunks perezosos; sacarlo costaba +1,8 KiB
   de JS en total.
   ------------------------------------------------------------------------- */

export { default as VideoHost } from "../player/VideoHost.jsx";

export default function ShellExtras({ view, divider }) {
  return (
    <>
      <StreamErrors />
      <PanelDivider active={divider} />
      <BulkBar view={view} />
      <UpdateCard />
    </>
  );
}
