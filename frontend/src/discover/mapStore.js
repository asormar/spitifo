import { useEffect, useMemo, useState } from "react";
import { decodeMap, genreIndex, normalize } from "./map.js";
import { fetchMapFile, forgetMapFile } from "./mapFile.js";

/* El mapa se decodifica una vez por sesion a arreglos tipados y lo comparten
   Descubrir, sus paginas y las listas de genero. Si falla se olvida la promesa
   para que "Reintentar" vuelva a pedirlo. */
let promise = null;
let ready = null;
export function loadMap() {
  promise ||= fetchMapFile()
    .then(decodeMap)
    .then((data) => (ready = { data, idx: genreIndex(data) }))
    .catch((e) => {
      promise = null;
      forgetMapFile();
      throw e;
    });
  return promise;
}

/* Adelanto: App lo llama en cuanto el usuario elige Descubrir. */
export const warmMap = () => {
  loadMap().catch(() => {});
};

/* { data, idx, error, retry, find(nombre) }: `data` es null hasta que llega;
   `find` da el indice de un genero o -1. */
export function useMap(on = true) {
  const [map, setMap] = useState(ready);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!on || map) return undefined;
    let alive = true;
    loadMap().then((m) => alive && setMap(m), () => alive && setError(true));
    return () => {
      alive = false;
    };
  }, [on, map, attempt]);
  return useMemo(() => ({
    data: map?.data ?? null,
    error: error && !map,
    retry: () => {
      setError(false);
      setAttempt((n) => n + 1);
    },
    find: (name) => map?.idx.get(normalize(name)) ?? -1,
  }), [map, error]);
}
