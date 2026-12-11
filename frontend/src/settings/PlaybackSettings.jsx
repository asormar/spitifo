import { Icon } from "./icons.jsx";
import {
  CROSSFADE_MAX, QUALITY_OPTIONS, crossfadeLabel, useAutoSaver,
  useCrossfade, useQuality, useSkipSilence,
} from "./playbackSettings.js";
import "./playback.css";

/* ---------------------------------------------------------------------------
   REPRODUCCIÓN Y DATOS

   La calidad y el ahorro son decisiones (cobalto), nunca sonido: el único rosa
   de esta pantalla no aparece, porque aquí no se reproduce nada. El crossfade
   también es cobalto por la misma razón. El motor lee el paso guardado; esta
   vista solo lo elige y lo conserva.
   ------------------------------------------------------------------------- */

export default function PlaybackSettings() {
  const [quality, setQuality] = useQuality();
  const [automatic, setAutomatic] = useAutoSaver();
  const [step, setStep] = useCrossfade();
  const [skipSilence, setSkipSilence] = useSkipSilence();

  return (
    <div className="pb">
      <div className="pb__group" role="radiogroup" aria-label="Calidad de transmisión">
        <p className="settings__label">Calidad de transmisión</p>
        {QUALITY_OPTIONS.map((option) => {
          const selected = quality === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              className={selected ? "pb__q is-sel" : "pb__q"}
              onClick={() => setQuality(option.id)}
            >
              <span className="pb__dot" aria-hidden="true" />
              <span className="pb__tx">
                <b>{option.label}</b>
                <small>{option.sub}</small>
              </span>
              <span className="pb__mb">{option.mb}</span>
            </button>
          );
        })}
        <p className="settings__note">MB estimados para una canción de 3:30 al transmitir. Lo que ya bajaste no cambia.</p>
      </div>

      <div className="pb__row">
        <span className="pb__ic"><Icon name="WifiSlash" size="md" /></span>
        <div className="pb__tx">
          <p className="settings__label">Ahorro de datos automático</p>
          <p className="settings__note">
            Usa «Ahorro de datos» en itinerancia o sin Wi-Fi; vuelve a tu nivel al reconectarte.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={automatic}
          aria-label="Activar ahorro automático"
          className={`settings__switch ${automatic ? "is-on" : ""}`}
          onClick={() => setAutomatic(!automatic)}
        >
          <span />
        </button>
      </div>

      <div className="pb__group">
        <p className="settings__label">Reproducción</p>
        <div className="pb__xfade">
          <div className="pb__xfade-head">
            Crossfade <span className="pb__xfade-val">{crossfadeLabel(step)}</span>
          </div>
          <input
            type="range"
            className="pb__xfade-range"
            min="0"
            max={CROSSFADE_MAX}
            step="1"
            value={step}
            aria-label="Duración del crossfade"
            onChange={(e) => setStep(Number(e.target.value))}
          />
          <div className="pb__ticks"><span>Apagado</span><span>1 s</span><span>2 s</span></div>
          <p className="settings__note">
            Funde el final de una canción con el principio de la siguiente. En «Apagado», las
            canciones simplemente empiezan y terminan limpias.
          </p>
        </div>
        <div className="pb__row">
          <span className="pb__ic"><Icon name="SkipForward" size="md" weight="fill" /></span>
          <div className="pb__tx">
            <p className="settings__label">Saltar silencios</p>
            <p className="settings__note">Salta el silencio del principio y del final de cada canción. No cambia tus archivos.</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={skipSilence}
            aria-label="Saltar silencios"
            className={`settings__switch ${skipSilence ? "is-on" : ""}`}
            onClick={() => setSkipSilence(!skipSilence)}
          >
            <span />
          </button>
        </div>
        <div className="pb__row pb__row--always">
          <span className="pb__ic pb__ic--ok"><Icon name="Check" size="md" /></span>
          <div className="pb__tx">
            <p className="settings__label">Reproducción sin cortes</p>
            <p className="settings__note">
              Siempre activa: la siguiente canción se prepara antes para acortar la pausa entre ambas.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
