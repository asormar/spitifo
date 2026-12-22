/* ---------------------------------------------------------------------------
   PORTADAS DE LAS LISTAS

   El disco de la marca, colocado de otra forma en cada lista. Son
   dibujos: colores fijos en los dos temas.
   ------------------------------------------------------------------------- */

const PINK = "#ff4fa3";
const INK = "#11111c";

const Disc = ({ x, y, r }) => (
  <>
    <circle cx={x} cy={y} r={r} fill={INK} />
    {[0, 1, 2, 3, 4].map((i) => (
      <circle key={i} cx={x} cy={y} r={r * (0.46 + i * 0.1)} fill="none" stroke="#fff" strokeOpacity=".17" strokeWidth="1.6" />
    ))}
    <circle cx={x} cy={y} r={r * 0.34} fill={PINK} />
    <circle cx={x} cy={y} r={r * 0.07} fill="#fff" />
  </>
);

const ART = {
  weekly: ["#3045ff", () => (
    <>
      <g fill="none" stroke="#fff" strokeWidth="7" strokeLinecap="round">
        {[0, 1, 2, 3, 4, 5, 6].map((i) => {
          const r = 72 + i * 13;
          return <path key={i} d={`M${150 - r} 150A${r} ${r} 0 0 1 150 ${150 - r}`} strokeOpacity={1 - i * 0.12} />;
        })}
      </g>
      <Disc x={150} y={150} r={58} />
    </>
  )],
  news: ["#ffc53d", () => (
    <>
      <Disc x={118} y={74} r={66} />
      <path d="M22 84h132a10 10 0 0 1 10 10v116H12V94a10 10 0 0 1 10-10z" fill="#fff" />
      <path d="M12 150h152v60H12z" fill="#e45741" />
      <circle cx="46" cy="118" r="12" fill={INK} />
    </>
  )],
  replay: ["#0f7a55", () => (
    <>
      <path d="M100 26a74 74 0 1 1-70 50" fill="none" stroke="#bdf5d3" strokeWidth="12" strokeLinecap="round" />
      <path d="M14 92l14-32 26 22z" fill="#bdf5d3" stroke="#bdf5d3" strokeWidth="6" strokeLinejoin="round" />
      <Disc x={100} y={100} r={52} />
    </>
  )],
};

export function ListCover({ kind }) {
  const [bg, Art] = ART[kind];
  return (
    <span className="mcv">
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <rect width="200" height="200" fill={bg} />
        <Art />
      </svg>
    </span>
  );
}
