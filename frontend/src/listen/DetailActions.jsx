import { useEffect, useState } from "react";
import { toneVars } from "../shared/cover.js";
import { cachedTones, loadCoverTones } from "../shared/coverColor.js";
import { keyUrl } from "../shared/api.js";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { useArtRecord } from "./art.js";
import { artSrc } from "./artLogic.js";
import { Cover, coverOf } from "./cards.jsx";
import { toneOf } from "./home.js";
import { Icon } from "./icons.jsx";
import { artistId } from "./library.js";

/* ---------------------------------------------------------------------------
   LA FILA DE ACCIONES DE LAS CINCO CABECERAS (R43)

   Tu lista, tu album, tu artista, el album del catalogo y el artista del
   catalogo: arriba Volver, el hueco (Guardar o Descargar lista), Compartir y ⋯;
   bajo el titulo la linea de datos y, debajo, Reproducir y Aleatorio.
   ------------------------------------------------------------------------- */

/* `back`, `play` y `slot` son botones ya hechos; `title` solo sale al bajar
   (tus fichas). Sin `onMore` (renombrando una lista) no
   hay ⋯; sin `onShare` (una carpeta), tampoco Compartir. */
export function DetailBar({ back, title, play, slot, name, onShare, onMore, moreRef, className }) {
  return (
    <div className={`dtop ${className}`}>
      {back}
      <span className="dbar__title">{title}</span>
      {play}
      {slot}
      {onShare && (
        <button type="button" className="cbtn" aria-label={`Compartir ${name}`} title="Compartir" onClick={onShare}>
          <Icon name="Share" size="lg" />
        </button>
      )}
      {onMore && (
        <button
          ref={moreRef}
          type="button"
          className="cbtn"
          aria-label={`Más opciones de ${name}`}
          title="Más opciones"
          aria-haspopup="menu"
          onClick={(e) => onMore(e.currentTarget)}
        >
          <Icon name="DotsThree" size="lg" />
        </button>
      )}
    </div>
  );
}

/* `playing`: suena algo de esta ficha. Aleatorio marca el modo del motor solo
   mientras suena esta ficha: entonces lo apaga; si no, hace su aleatorio. */
export function PlayActions({ playing, onPlay, onShuffle, disabled, playRef }) {
  const shuffled = useEngine((s) => s.shuffle) && Boolean(playing);
  return (
    <div className="dplay">
      <button ref={playRef} type="button" className="btn btn--pink" data-autofocus={disabled ? undefined : ""}
        disabled={disabled} onClick={onPlay}>
        <Icon name={playing ? "Pause" : "Play"} size="md" weight="fill" />
        {playing ? "Pausar" : "Reproducir"}
      </button>
      <button type="button" className="btn btn--ghost" aria-pressed={shuffled ? "true" : "false"}
        disabled={disabled} onClick={() => (shuffled ? engine.setShuffle(false) : onShuffle())}>
        <Icon name="Shuffle" size="md" />
        Aleatorio
      </button>
    </div>
  );
}

/* «Quien · cuanto». `who` es un texto o un boton; lo que falte no se pinta. */
export function MetaLine({ avatar, who, parts }) {
  const rest = parts.filter(Boolean).join(" · ");
  if (!who && !rest) return null;
  return (
    <p className="dline">
      {avatar}
      {typeof who === "string" ? <b>{who}</b> : who}
      {rest && <span>{who ? `· ${rest}` : rest}</span>}
    </p>
  );
}

/* La foto del artista, solo si la hay: la suya o una portada de tu biblioteca. */
export function ArtistAvatar({ name, artists }) {
  const id = artistId({ artist: name });
  const group = artists?.find((a) => a.id === id);
  const own = useArtRecord(id);
  const src = group && coverOf(group.entries);
  if (!src && !own) return null;
  return <Cover tone={toneOf(name)} label={name} src={src} target={id} size={24} round className="dline__av" />;
}

/* El estilo de un contenedor .dtint: pinta ya con coverTone y cambia al color
   de la portada (la foto propia gana) cuando se ha podido leer. */
export function useHeaderTint(tone, src, target) {
  const url = artSrc(useArtRecord(target), keyUrl) || src;
  /* Leido, el tono queda en la cache: el estado solo pide repintar. */
  const [, repaint] = useState();
  useEffect(() => {
    if (!url) return undefined;
    let live = true;
    loadCoverTones(url).then((read) => {
      if (live && read) repaint(url);
    });
    return () => {
      live = false;
    };
  }, [url]);
  const tones = cachedTones(url);
  return { ...toneVars(tone), ...(tones && { "--tone-l": tones.l, "--tone-d": tones.d }) };
}
