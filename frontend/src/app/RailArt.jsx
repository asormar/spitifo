import { keyUrl } from "../shared/api.js";
import { coverTone, toneVars } from "../shared/cover.js";
import { Cover, Mosaic } from "../listen/cards.jsx";
import { mosaicTones } from "../listen/home.js";
import { mosaicSources } from "../listen/libraryView.js";
import { initial } from "../listen/rows.jsx";

/* El cuadro de una lista en el riel plegado: la portada elegida, el mosaico si
   tiene cuatro portadas, la primera si tiene menos y, sin ninguna, su inicial
   sobre su color. Va en un trozo aparte: el entry no arrastra cards.jsx. */
export default function RailArt({ p, byKey, savedById }) {
  const srcs = p.cover_key ? [keyUrl(p.cover_key)] : mosaicSources(p.keys, byKey, savedById, keyUrl);
  if (srcs.length >= 4) return <Mosaic tones={mosaicTones(p.keys, byKey)} srcs={srcs} />;
  const tone = coverTone(p.name);
  if (srcs.length) return <Cover tone={tone} label={p.name} src={srcs[0]} />;
  return (
    <span className="cv" style={toneVars(tone)}>
      <span>{initial(p.name)}</span>
    </span>
  );
}
