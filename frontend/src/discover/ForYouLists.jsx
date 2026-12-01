import { useLayoutEffect, useRef } from "react";
import { cx } from "../shared/ui.jsx";
import { coverTone, toneVars } from "../shared/cover.js";
import { becauseText, initials, percent, percentLabel } from "../shared/format.js";
import { Icon } from "./icons.jsx";
import { swipeDecision, swipeOffset, swipeProgress } from "./gestures.js";
import { useDrag } from "./useDrag.js";

/* ---------------------------------------------------------------------------
   PIEZAS DE "PARA TI": filas de artistas, generos y los estados vacios

   Todo lo que va dentro del panel salvo el marco (hoja inferior o panel
   lateral) y los gestos del marco, que viven en ForYou.jsx.
   ------------------------------------------------------------------------- */

const genreColor = (data, i) => (i >= 0 ? `var(--genre-${data.c[i]})` : "var(--dim)");

/* --- Estados ---------------------------------------------------------------- */

/* Lo que se ve cuando no hay filas de artistas (o de generos). */
export function StateBlock({ kind, status, onRestore, onRetry, onStart, onExplore }) {
  if (kind === "warm") {
    const { done, total } = status;
    return (
      <div className="fy-card">
        <div className="fy-card__row">
          <p className="fy-card__t">Conociendo tus artistas…</p>
          {total > 0 && (
            <span className="fy-card__n">
              {done} de {total}
            </span>
          )}
        </div>
        <div
          className="fy-bar"
          role="progressbar"
          aria-label="Conociendo tus artistas"
          aria-valuemin={0}
          aria-valuemax={Math.max(total, 1)}
          aria-valuenow={Math.min(done, Math.max(total, 1))}
        >
          <div className="fy-bar__fill" style={{ transform: `scaleX(${total > 0 ? Math.min(1, done / total) : 0})` }} />
        </div>
        <p className="fy-card__p">Mientras tanto, escucha una muestra.</p>
        {onStart && (
          <button type="button" className="fy-ghost fy-ghost--act" onClick={onStart}>
            Escuchar muestra
          </button>
        )}
      </div>
    );
  }
  if (kind === "loading") {
    return (
      <div className="fy-card" role="status">
        <p className="fy-card__p fy-card__p--first">Cargando recomendaciones…</p>
      </div>
    );
  }
  const copy = {
    offline: "Sin conexión: vuelve a intentarlo cuando tengas red.",
    empty: "Todavía no hay recomendaciones. Empieza por aquí.",
    hidden: "Has ocultado todos los artistas.",
    error: "No se pudieron cargar las recomendaciones.",
  }[kind];
  const action = kind === "hidden" ? ["Mostrar de nuevo", onRestore] : kind === "error" || kind === "offline" ? ["Reintentar", onRetry] : null;
  return (
    <div className="fy-card fy-card--c">
      <p className="fy-card__t fy-card__t--s">{copy}</p>
      {kind === "empty" ? (
        <>
          {onStart && (
            <button type="button" className="fy-ghost fy-ghost--act" onClick={onStart}>
              Escuchar muestra
            </button>
          )}
          {onExplore && (
            <button type="button" className="fy-ghost fy-ghost--act" onClick={onExplore}>
              Explorar un género
            </button>
          )}
        </>
      ) : (
        action && (
          <button type="button" className="fy-ghost" onClick={action[1]}>
            {action[0]}
          </button>
        )
      )}
    </div>
  );
}

/* --- Artistas --------------------------------------------------------------- */

/* Cada opcion con su glifo; el color del glifo lo pone el CSS (acento / mal). */
const MENU_ITEMS = [
  ["search", "Buscar para descargar", "DownloadSimple"],
  ["hide", "No me interesa", "Prohibit"],
];

/* Menu de la fila: flechas para moverse, abre hacia arriba si abajo no cabe. */
function RowMenu({ onPick, listRef }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    el.querySelector("button").focus({ preventScroll: true });
    /* En la hoja la lista llega mas abajo que la ventana: el borde es el de la
       barra de pestanas (en ancho no hay y `height` es 0). */
    const nav = document.querySelector(".tabbar, .dots")?.getBoundingClientRect();
    const edge = Math.min(
      (listRef.current || document.documentElement).getBoundingClientRect().bottom,
      nav?.height ? nav.top : Infinity
    );
    if (el.getBoundingClientRect().bottom > edge) el.dataset.up = "";
  }, [listRef]);

  const onKeyDown = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...ref.current.querySelectorAll("button")];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
  };

  return (
    <div ref={ref} className="fy-menu" role="menu" onKeyDown={onKeyDown}>
      {MENU_ITEMS.map(([kind, text, glyph]) => (
        <button key={kind} type="button" role="menuitem" onClick={() => onPick(kind)}>
          <Icon name={glyph} size="md" />
          {text}
        </button>
      ))}
    </div>
  );
}

/* Una fila. Deslizar a la izquierda (dedo o raton) la descarta; los botones
   siguen siendo botones. Si el arrastre es vertical se abandona y la lista se
   desplaza (touch-action: pan-y en el CSS). */
export function ArtistRow({
  row,
  data,
  selected,
  leaving,
  menuOpen,
  busy,
  listRef,
  onSelect,
  onPlay,
  onToggleMenu,
  onMenuPick,
  onHide,
  onPreview,
}) {
  const rowRef = useRef(null);
  const innerRef = useRef(null);
  const width = useRef(0);
  const drag = useDrag({
    axis: "x",
    onStart: () => {
      width.current = innerRef.current.offsetWidth;
      rowRef.current.dataset.swipe = "";
      if (menuOpen) onToggleMenu();
    },
    onMove: ({ dx }) => {
      innerRef.current.style.transform = `translateX(${swipeOffset(dx, width.current)}px)`;
      rowRef.current.style.setProperty("--sw", swipeProgress(dx, width.current).toFixed(3));
    },
    onEnd: ({ dx, vx, cancelled }) => {
      delete rowRef.current.dataset.swipe;
      rowRef.current.style.removeProperty("--sw");
      /* Sin estilo propio, manda la clase: vuelve a su sitio o sigue de largo. */
      innerRef.current.style.transform = "";
      if (!cancelled && swipeDecision(dx, width.current, vx) === "dismiss") onHide();
    },
  });

  const onKeyDown = (e) => {
    if ((e.key === "Delete" || e.key === "Backspace") && !e.target.closest(".fy-menu")) {
      e.preventDefault();
      onHide();
    }
  };

  const tone = coverTone(row.name);
  const why = becauseText(row.because) || row.genres.slice(0, 2).join(" · ");
  /* `gidx` va alineado con `genres`: -1 = ese genero no esta en el mapa. */
  const chips = row.genres.slice(0, 2).map((name, n) => ({ name, i: row.gidx[n] }));
  return (
    <li
      ref={rowRef}
      className={cx("fy-row", leaving && "is-leaving")}
      onKeyDown={onKeyDown}
      onPointerEnter={(e) => e.pointerType === "mouse" && onPreview(row)}
      onPointerLeave={(e) => e.pointerType === "mouse" && onPreview(null)}
    >
      <div className="fy-row__clip">
        <div className="fy-row__hide" aria-hidden="true">
          No me interesa
        </div>
        <div ref={innerRef} className={cx("fy-row__in", selected && "is-sel")} {...drag}>
          <button
            type="button"
            className="fy-row__main"
            aria-pressed={selected}
            aria-label={
              selected
                ? `Quitar el resaltado de ${row.name}`
                : `Resaltar en el mapa los géneros de ${row.name}`
            }
            onClick={onSelect}
          >
            <span className="fy-av" style={toneVars(tone)} aria-hidden="true">
              {initials(row.name)}
            </span>
            <span className="fy-row__txt">
              <span className="fy-row__name">{row.name}</span>
              {why && <span className="fy-row__why">{why}</span>}
              {selected && chips.length > 0 && (
                <span className="fy-chips">
                  {chips.map((c) => (
                    <span key={c.name} className="fy-chip">
                      <i style={{ background: genreColor(data, c.i) }} aria-hidden="true" />
                      {c.name}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </button>
          <button
            type="button"
            className={cx("fy-btn fy-btn--play", busy && "is-busy")}
            aria-label={`Escuchar muestra de ${row.name}`}
            aria-busy={busy}
            onClick={onPlay}
          >
            <Icon name="Play" weight="fill" size="md" />
          </button>
          <button
            type="button"
            className="fy-btn fy-btn--more fy-more"
            aria-label={`Más acciones: ${row.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={onToggleMenu}
          >
            <Icon name="DotsThree" size="md" />
          </button>
          {menuOpen && <RowMenu onPick={onMenuPick} listRef={listRef} />}
        </div>
      </div>
    </li>
  );
}

/* --- Generos ---------------------------------------------------------------- */

/* "Tus generos" (con su barra) y "Para explorar" (vecinos que aun no son tuyos). */
export function GenresTab({ data, mine, explore, busy, onOpen, onPlay }) {
  const top = mine.length ? mine[0].share : 1;
  return (
    <>
      {mine.length > 0 && (
        <>
          <h3 className="fy-h">Tus géneros</h3>
          <div className="fy-gen__head" aria-hidden="true">
            <span>Género</span>
            <span>Cuota de tus escuchas</span>
          </div>
          <ol className="fy-list">
            {mine.map((g, n) => {
              const body = (
                <>
                  <span className="fy-gen__rank" aria-hidden="true">
                    {n + 1}
                  </span>
                  <span className="fy-gen__body">
                    <span className="fy-gen__top">
                      <span className="fy-gen__name">
                        <i style={{ background: genreColor(data, g.i) }} aria-hidden="true" />
                        <span>{g.name}</span>
                      </span>
                      <span className="fy-gen__pct">{percent(g.share)}</span>
                    </span>
                    <span className="fy-gen__bar" aria-hidden="true">
                      <span style={{ width: `${Math.round((g.share / top) * 100)}%`, background: genreColor(data, g.i) }} />
                    </span>
                  </span>
                </>
              );
              return (
                <li key={g.name}>
                  {g.i >= 0 ? (
                    <button
                      type="button"
                      className="fy-gen"
                      aria-label={`${g.name}, ${percentLabel(g.share)}. Ver en el mapa`}
                      onClick={() => onOpen(g.i)}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="fy-gen fy-gen--off">{body}</div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {explore.length > 0 && (
        <>
          <h3 className="fy-h fy-h--gap">Para explorar</h3>
          <ul className="fy-list">
            {explore.map(({ i, near }) => {
              const name = data.names[i];
              return (
                <li key={i} className="fy-exp">
                  <button
                    type="button"
                    className="fy-exp__main"
                    aria-label={`${name}, cerca de ${data.names[near]}. Ver en el mapa`}
                    onClick={() => onOpen(i)}
                  >
                    <i style={{ background: genreColor(data, i) }} aria-hidden="true" />
                    <span className="fy-row__txt">
                      <span className="fy-row__name">{name}</span>
                      <span className="fy-exp__near">cerca de {data.names[near]}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className={cx("fy-btn fy-btn--play", busy === name && "is-busy")}
                    aria-label={`Escuchar muestra de ${name}`}
                    aria-busy={busy === name}
                    onClick={() => onPlay(name)}
                  >
                    <Icon name="Play" weight="fill" size="md" />
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}
