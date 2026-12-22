import { Suspense, lazy, useState } from "react";

/* La pagina de una lista va en su chunk (como listen/pageLoader.jsx): resuelta
   una vez, abrir otra no deja un cuadro en blanco. */
let Ready = null;
export const loadMadePage = () =>
  import("./MadePage.jsx").then((m) => {
    Ready = m.default;
    return m;
  });
const Lazy = lazy(loadMadePage);

export default function LazyMadePage(props) {
  const [View] = useState(() => Ready ?? Lazy);
  return (
    <Suspense fallback={null}>
      <View {...props} />
    </Suspense>
  );
}
