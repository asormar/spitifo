/* Marca "Disco": la palabra "spitif" y un disco de vinilo como "o" final.
   El disco lee los colores del tema (tinta, rosa, superficie), asi que no
   lleva colores propios. `spinning` lo hace girar (mientras suena audio).
   Con el riel plegado, desktop.css esconde la palabra (`.logo__word`) y
   queda solo el disco centrado; el nombre accesible no cambia.
   Gira la caja y no el <svg>: Chromium repinta un <svg> animado en el hilo
   principal en cada cuadro; la caja la mueve el compositor. */
export default function Logo({ spinning = false }) {
  return (
    <span className="logo" role="img" aria-label="spitifo">
      <span className="logo__word" aria-hidden="true">spitif</span>
      <span className={spinning ? "logo__o is-spin" : "logo__o"} aria-hidden="true">
        <svg viewBox="0 0 100 100">
          <circle className="logo__rec" cx="50" cy="50" r="50" />
          <circle className="logo__gr" cx="50" cy="50" r="36.8" strokeWidth="1.4" />
          <circle className="logo__gr" cx="50" cy="50" r="49.4" strokeWidth="1.2" />
          <g transform="translate(50 50)">
            <path className="logo__p" d="M0 0V-19A19 19 0 0 1 19 0ZM0 0V19A19 19 0 0 1-19 0Z" />
            <path className="logo__p2" d="M0 0H19A19 19 0 0 1 0 19ZM0 0H-19A19 19 0 0 1 0-19Z" />
          </g>
          <circle className="logo__hole" cx="50" cy="50" r="4.5" />
        </svg>
      </span>
    </span>
  );
}
