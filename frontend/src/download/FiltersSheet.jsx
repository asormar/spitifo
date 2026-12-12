import Sheet, { SheetBar } from "../shared/Sheet.jsx";
import { cx } from "../shared/ui.jsx";
import Choice from "./Choice.jsx";
import SourceLegend from "./SourceLegend.jsx";
/* SquaresFour ya está registrada en listen/icons: reutilizar ese Icon evita
   duplicar la ruta en el bundle (presupuesto JS) y el glifo es el mismo. */
import { Icon } from "../listen/icons.jsx";
import { YT_OFF } from "./searchNotices.js";

/* ---------------------------------------------------------------------------
   HOJA DE FILTROS DE BUSCAR

   Todo lo que antes ocupaba tres filas de chips encima de los resultados
   (modo, «solo enteras» y fuente) vive aquí, en una hoja: al abrirla, la fila
   de resultados queda a la vista con un solo grupo de chips por tipo. Cambiar
   el modo relanza la búsqueda igual que antes (lo hace useSearchRun al ver
   que cambia `mode`); el resto filtra sobre lo que ya está en pantalla.
   ------------------------------------------------------------------------- */

const MODE_ROWS = [
  { id: "matched", label: "Música", sub: "Canciones enteras con los datos del disco", icon: "MusicNotes" },
  { id: "sources", label: "Todas las fuentes", sub: "Suma Internet Archive, Jamendo, Wikimedia y YouTube", icon: "SquaresFour" },
  { id: "ytdlp", label: "Solo YouTube", sub: "Canciones enteras, sin los datos del disco", icon: "Play:fill" },
];

export default function FiltersSheet({
  anchor,
  onClose,
  mode,
  setMode,
  filter,
  setFilter,
  sourceChip,
  setSourceChip,
  sources = [],
  count = 0,
  ytDead = false,
}) {
  const clear = () => {
    setMode("matched");
    setFilter("all");
    setSourceChip("all");
  };

  return (
    <Sheet title="Filtros" onClose={onClose} anchor={anchor}>
      <SheetBar title="Filtros" onClose={onClose} />
      <div className="filt">
        <p className="rm__g">Dónde buscar</p>
        <div role="radiogroup" aria-label="Dónde buscar">
          {MODE_ROWS.map((row) => (
            <button
              key={row.id}
              type="button"
              role="radio"
              aria-checked={mode === row.id}
              className="rm__i"
              title={row.id === "ytdlp" && ytDead ? YT_OFF : undefined}
              onClick={() => setMode(row.id)}
            >
              <span className="rm__h">
                <Icon name={row.icon} size="md" />
                <span className="rm__tx">
                  {row.label}
                  <small>{row.sub}</small>
                </span>
              </span>
              <span className={cx("fradio", mode === row.id && "is-on")} aria-hidden="true" />
            </button>
          ))}
        </div>

        <p className="rm__g">Mostrar</p>
        <div className="rm__i">
          <span className="rm__h">
            <Icon name="Check" size="md" />
            <span className="rm__tx">
              Solo canciones enteras
              <small>Oculta los avances de 30 segundos</small>
            </span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={filter === "full"}
            aria-label="Solo canciones enteras"
            className={cx("settings__switch", filter === "full" && "is-on")}
            onClick={() => setFilter(filter === "full" ? "all" : "full")}
          >
            <span />
          </button>
        </div>

        <p className="rm__g">Fuente</p>
        <Choice
          options={sources}
          value={sourceChip}
          /* Tocar otra vez la fuente elegida la quita, como en la fila. */
          onChange={(id) => setSourceChip(id === sourceChip ? "all" : id)}
          ariaLabel="Filtrar por fuente"
        />
        <p className="fine">Las fuentes sin resultados no salen.</p>
        <SourceLegend />

        <div className="filt__foot">
          <button type="button" className="btn btn--ghost" onClick={clear}>
            Quitar filtros
          </button>
          <button type="button" className="btn btn--acc" onClick={onClose}>
            Ver {count} resultados
          </button>
        </div>
      </div>
    </Sheet>
  );
}
