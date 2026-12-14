import { Fragment, memo, useState } from "react";
import { useNav } from "../app/useNav.js";
import { selection, useSelected } from "../app/selection.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { npLinks } from "../player/npLinks.js";
import { goToArtistWhenCurrent } from "./resultMenuActions.js";
import { requestSearch } from "./searchRequest.js";
import { Bars, RowImg, initial, linkProps, useVisibleStream } from "../listen/rows.jsx";
import { rowKey } from "../shared/api.js";
import { coverTone, toneClass, toneVars } from "../shared/cover.js";
import { fmtSize, fmtTime } from "../shared/format.js";
import { cx } from "../shared/ui.jsx";
import { provenance } from "./constants.js";
import { thumbUrl } from "./artwork.js";
import DlRing, { useDl } from "./DlRing.jsx";
import { Icon } from "./icons.jsx";
import { V_LABEL, VerdictPill } from "../shared/Verdict.jsx";
import { useVerdict, verdictKey, verdictOf } from "./verdict.js";
import { dlWaiting } from "./searchPlan.js";
import { versionTag } from "./versionTag.js";
import { rowChip, rowPlayPlan } from "./rowPlayPlan.js";
import { matchState } from "./searchWaves.js";
import { queueOf, useResultPlayback } from "./resultPlayback.js";

/* ---------------------------------------------------------------------------
   UN RESULTADO

   Una sola marca para el telefono (fila) y el escritorio (tabla, desde 960 px:
   lo decide el CSS). Las dos formas de la fuente (codigo corto / nombre entero)
   y de los datos estan en el DOM; el CSS enseña una. Tocar el cuerpo reproduce,
   el ultimo hueco descarga y el ⋯ abre el menu (guardar vive en el menu).
   ------------------------------------------------------------------------- */

/* La portada de iTunes/YouTube; sin ella (o si no carga) la generada. */
export function Thumb({ t }) {
  const [broken, setBroken] = useState(false);
  const video = t.source === "ytdlp";
  const tone = coverTone(t.artist, t.album);
  return (
    <span className={cx("thumb", video && "thumb--wide")}>
      {t.artwork_url && !broken ? (
        <RowImg src={thumbUrl(t.artwork_url)} w={video ? 96 : 58} h={video ? 54 : 58} onError={() => setBroken(true)} />
      ) : (
        <span className={cx("cv", toneClass(tone))} style={toneVars(tone)} aria-hidden="true">
          <span>{initial(t.artist || t.title)}</span>
        </span>
      )}
    </span>
  );
}

/* El artista o el album de un resultado, con el mismo destino que «Ir a» del
   menu ⋯. Sin pagina de artista se busca su nombre. Los contextos se leen aqui
   para que navegar no repinte las filas, que son memo. */
function RowLink({ kind, text, to }) {
  const nav = useNav();
  const listen = useListen();
  const go = (e) => {
    if (to.sheet) return nav.open({ ...to.sheet, anchor: e.currentTarget });
    goToArtistWhenCurrent({
      name: to.name,
      entries: [{ artist: to.name, artist_id: to.view?.id }],
      locationToken: listen?.ctx.locationToken,
      onView: (view) => nav.goTo("search", view),
      onMiss: (name) => {
        requestSearch(name);
        nav.goTab("search", { root: true });
      },
    });
  };
  return <span {...linkProps(kind, text, go)}>{text}</span>;
}

/* La seleccion de PC guarda entradas con clave propia; un resultado aun no es
   de la biblioteca y viaja entero (BulkBar lo encola o lo guarda). */
const pickOf = (t, query) => ({ key: `r:${rowKey(t)}`, result: t, query });

export const factsOf = (t) =>
  [t.duration_s ? fmtTime(t.duration_s) : null, fmtSize(t.extra?.size_mb), t.extra?.format]
    .filter(Boolean)
    .join(" · ");

export const ResultRow = memo(function ResultRow({ t, i, query, busy, downloaded, onDl, onMenu, queue, source, afterQueue, variant, albumArtist }) {
  const v = verdictOf(t, useVerdict(verdictKey(t, query)));
  /* «Sin verificar» y «Solo 30 s» no son veredictos: solo se pintan los que
     dicen algo despues de mirar el archivo. */
  const realV = v === "match" || v === "partial" || v === "mismatch" ? v : null;
  const title = t.title || "sin título";
  const prov = provenance(t);
  const provText = prov.split ? `datos de ${prov.ficha}, archivo de ${prov.archivo}` : prov.archivo;
  const mainEl = (e) => e.currentTarget.querySelector(".res__main") || e.currentTarget;
  const facts = factsOf(t);
  const more = factsOf({ ...t, duration_s: 0 });
  const artist = t.artist || "artista desconocido";
  /* «Remezcla» o «Versión» cuando la búsqueda no pidió esa versión: manda el
     texto (versionTag) y, si el backend ya marcó la pista con
     `extra.version`, esa marca también cuenta aunque el texto no traiga la
     palabra (un directo, por ejemplo, cae como «Versión»). */
  const vtag = versionTag(title, artist, query) || (t.extra?.version ? "Versión" : null);
  const alb = t.album && t.album !== t.title ? t.album : null;
  const year = t.year;
  /* En una pista de album no se repite la portada ni «Artista, Album, año»:
     solo el artista cuando no es el del disco (colaboraciones, recopilatorios).
     El nombre accesible de abajo sigue siendo el completo. */
  const track = variant === "track";
  const links = npLinks({ result: t }, null);
  /* La segunda linea por partes: [texto, tipo de enlace, destino]. */
  const sub = (
    track
      ? [albumArtist && t.artist && t.artist !== albumArtist && [t.artist, "artista", links.artist]]
      : [
          variant !== "popular" && [artist, "artista", links.artist],
          alb && [alb, "álbum", links.album],
          year && [year],
        ]
  ).filter(Boolean);
  const linked = sub.some((part) => part[2]);
  const Box = linked ? "div" : Fragment;
  const plan = rowPlayPlan(t);
  /* En disco/artista (no en Buscar, que ya prepara los dos primeros): la fila
     que entra en pantalla deja su stream listo antes del toque. */
  const visRef = useVisibleStream(variant && plan === "stream" ? t.extra.webpage_url : null);
  const state = matchState(t);
  const chip = rowChip(t, plan);
  const { play, intent, isCurrent, playing, resolving } = useResultPlayback({ t, query, queue, source, afterQueue });
  const dls = useDl(t, busy, downloaded);
  /* Las pistas de la hoja de un album no se eligen: la barra quedaria debajo. */
  const selected = useSelected(`r:${rowKey(t)}`) && !track;
  const onMain = (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (track || !(mod || e.shiftKey)) {
      selection.clear();
      return play();
    }
    const list = queueOf(queue).filter((x) => !(x.extra?.is_group && x.extra?.track_count > 1));
    if (e.shiftKey) selection.range(list.map((x) => pickOf(x, query)), `r:${rowKey(t)}`, { id: source, add: mod });
    else selection.toggle(pickOf(t, query), source);
  };
  /* El anillo se queda en pantalla mientras corre Y mientras esta fallido: un
     error no puede volver la fila a su estado de "nunca se intento". */
  const wait = dlWaiting(dls);

  /* El nombre accesible empieza por lo que hace el toque. Las comas separan las
     partes (lector encadena "Let Down Radiohead" sin ellas) y el nombre entero
     de la fuente sustituye a la sigla, que se oye como letras sueltas. */
  const people = [artist, alb, year].filter(Boolean).join(", ");
  const aria = [
    `${isCurrent && playing ? "Pausar" : "Reproducir"} ${title}, ${people}`,
    vtag,
    realV && V_LABEL[realV],
    resolving ? "buscando la canción entera" : null,
    chip === "seek" ? "buscando la versión entera" : null,
    chip === "30" && !resolving ? "avance de 30 s" : null,
    chip === "busy" && !resolving ? "YouTube ocupado, avance de 30 s" : null,
    downloaded ? "descargada" : null,
    provText,
    facts || null,
    selected && "seleccionada",
  ].filter(Boolean).join(", ");

  /* Lo que se ve de la fila: dentro del boton o, con enlaces, a su lado. */
  const body = (
    <>
      {!track && <Thumb t={t} />}
      <span className="res__txt">
        <span className="res__t" aria-hidden={linked || undefined}>{title}</span>
        {sub.length > 0 && (
          <span className="res__s">
            {sub.map(([text, kind, to], n) => (
              /* La coma va dentro, para que se corte con lo suyo. */
              <span key={n} className={kind ? undefined : "res__y"}>
                {!kind && n > 0 && ", "}
                {to ? <RowLink kind={kind} text={text} to={to} /> : text}
                {sub[n + 1]?.[1] && ", "}
              </span>
            ))}
          </span>
        )}
        <span className="res__m">
          {vtag && <span className="vb">{vtag}</span>}
          {isCurrent && <Bars on={playing} />}
          {chip === "seek" && !resolving && <span className="res__seek">Buscando</span>}
          {chip === "30" && !resolving && <span className="res__30">Avance de 30 s</span>}
          {chip === "busy" && !resolving && (
            <span className="res__30" title="YouTube ocupado: suena el avance de 30 s">
              YouTube ocupado
            </span>
          )}
          {realV && <VerdictPill v={realV} />}
          {resolving && (
            <span className="res__wait res__wait--now" role="status" aria-live="polite">
              <span className="sp" aria-hidden="true" />
              Buscando…
            </span>
          )}
          {downloaded && (
            <span className="here">
              <Icon name="ArrowCircleDown:fill" size="sm" />
              En este dispositivo
            </span>
          )}
          {!track && (
            <span className="sr-only">
              , {provText},{" "}
            </span>
          )}
          {t.duration_s > 0 && <span className="num">{fmtTime(t.duration_s)}</span>}
        </span>
      </span>
    </>
  );

  /* El ultimo hueco es Descargar, con los mismos estados que DlRing lee de
     dlState: en reposo un boton redondo, corriendo el anillo cobalto con su
     porcentaje, fallido para reintentar y, ya descargada, la marca verde sin
     boton. Guardar queda en el menu ⋯. */
  const dlControl = wait || dls.id === "err" ? (
    <DlRing t={t} busy={busy} downloaded={downloaded} onDl={onDl} />
  ) : dls.id === "done" ? (
    <span className="dlr res__done" data-s="done" role="img" aria-label="En este dispositivo">
      <Icon name="ArrowCircleDown:fill" size="md" />
    </span>
  ) : (
    <button
      type="button"
      className="cbtn"
      aria-label="Descargar"
      onClick={(e) => onDl?.(t, e.currentTarget)}
    >
      <Icon name="DownloadSimple" size="md" />
    </button>
  );

  return (
    <li
      ref={visRef}
      className={cx("res", isCurrent && "is-current", resolving && "is-resolving", selected && "is-selected")}
      style={{ "--i": i }}
      data-k={rowKey(t)}
      data-wave={state}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        const el = mainEl(e);
        onMenu(t, el, { x: e.clientX, y: e.clientY });
      }}
      onKeyDown={(e) => {
        if (!onMenu || !(e.shiftKey && e.key === "F10") && e.key !== "ContextMenu") return;
        e.preventDefault();
        const el = mainEl(e);
        const r = el.getBoundingClientRect();
        onMenu(t, el, { x: r.left + 24, y: r.bottom });
      }}
    >
      <span className="res__n num" aria-hidden="true">
        {i + 1}
      </span>
      <Box className="res__body">
        <button
          type="button"
          className="res__main"
          aria-label={aria}
          aria-current={isCurrent ? "true" : undefined}
          aria-busy={resolving || undefined}
          onClick={onMain}
          {...intent}
        >
          {!linked && body}
        </button>
        {linked && body}
      </Box>
      <span className="res__src">
        <b>{prov.ficha}</b>
        {prov.split && <span>audio: {prov.archivo}</span>}
      </span>
      <span className="res__f num">
        {t.duration_s ? fmtTime(t.duration_s) : null}
        {more && <span className="res__fx">{t.duration_s ? ` · ${more}` : more}</span>}
      </span>
      <span className="res__acts">
        {dlControl}
        <button
          type="button"
          className="res__more"
          aria-label={`Más opciones de ${title}`}
          title="Más opciones"
          aria-haspopup="menu"
          onClick={(e) => onMenu(t, e.currentTarget)}
        >
          <Icon name="DotsThree" size="md" />
        </button>
      </span>
    </li>
  );
});

/* Esqueleto con la forma de una fila, nunca un spinner generico. En una lista
   de pistas se cuenta el numero real y no se dibuja la portada. */
export function Skeleton({ count = 4, className, track }) {
  return (
    <ul className={cx("rlist", className)} aria-label="Buscando" aria-busy="true">
      {Array.from({ length: count }, (_, i) => (
        <li key={i} className="res skel" style={{ "--i": i }} aria-hidden="true">
          {!track && <span className="skel__a" />}
          <span className="skel__b">
            <i />
            <i />
          </span>
        </li>
      ))}
    </ul>
  );
}
