import { useEffect, useState } from "react";
import { pastedLink } from "./pasteLink.js";
import { useStore } from "./searchDraft.js";

/* La linea de confirmacion de Buscar. Su hueco esta siempre reservado, para
   que no empuje nada, y la region viva siempre montada: el texto entra un
   pintado despues (tambien al montar), asi se funde y el lector lo anuncia.
   `away`: Buscar no esta a la vista. */
export default function PasteNote({ q, away }) {
  const [pasted] = useStore(pastedLink);
  const on = !away && pasted !== "" && pasted === q.trim();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(on), [on]);
  useEffect(() => {
    if (away) pastedLink.set("");
  }, [away]);
  return (
    <p role="status" className="pnote">
      {on && ready && (
        <>
          <span aria-hidden="true">✓</span> Enlace de YouTube detectado · listo para buscar
        </>
      )}
    </p>
  );
}
