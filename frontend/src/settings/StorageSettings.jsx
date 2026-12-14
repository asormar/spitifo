import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.jsx";
import { API, fetchErr } from "../shared/api.js";
import { connectErrorText, driveSub, mergeCounts, patience, plural } from "./storageInfo.js";
import { isBackgrounded } from "../shared/screenState.js";
import QuotaBar from "./QuotaBar.jsx";
import SettingsSkeleton from "./SettingsSkeleton.jsx";
import RetryError from "./RetryError.jsx";
import { radioKeys } from "./controls.jsx";

const IS_ANDROID = /android/i.test(navigator.userAgent);
const RETRY_TEXT = "No se pudo completar. Vuelve a intentarlo.";
const WHERE = "Dónde guardas tu música";
const lead = <p className="settings__lead">¿{WHERE}?</p>;

/* Donde estaba la biblioteca la ultima vez que se pudo leer. Solo para
   ensenarlo con el servidor caido: nada decide con ello. */
const LAST = "spitifo-storage";
const lastKnown = (value) => {
  try {
    if (value) localStorage.setItem(LAST, value);
    return localStorage.getItem(LAST);
  } catch {
    return null;
  }
};

const wheel = <span className="sp" aria-hidden="true" />;

/* Dos carpetas «Spitifo» en Drive: aviso, confirmacion, avance y resultado.
   El estado lo da el backend; aqui solo se recuerda si se esta confirmando. */
function MergeNotice({ merge, busy, onStart, onDismiss }) {
  const [asking, setAsking] = useState(false);
  const { state, moved, total, repeated } = merge;
  const counts = mergeCounts(merge);
  const bad = state === "error";
  const button = (label, onClick, kind = "acc") => (
    <button type="button" className={`settings__btn settings__btn--${kind}`} onClick={onClick} disabled={busy}>
      {label}
    </button>
  );
  let mark, title, body, actions;
  if (state === "running") {
    mark = wheel;
    title = "Juntando carpetas…";
    body = (
      <>
        <div className="merge__bar" role="progressbar" aria-label={title} aria-valuemax={total} aria-valuenow={moved}>
          <span style={{ width: `${(moved / total || 0) * 100}%` }} />
        </div>
        <p>
          {total > 0 && `${moved} de ${plural(total, "archivo")}. `}
          Puedes seguir usando la app; si la cierras, seguirá la próxima vez.
        </p>
      </>
    );
  } else if (state === "done") {
    mark = "✓";
    title = "Listo: todo está en una sola carpeta";
    body = (
      <p>
        {counts && `Ya ves aquí ${counts}. `}
        {repeated ? (
          <>
            <b>{plural(repeated, "canción estaba", "canciones estaban")} en las dos carpetas</b>: se usa una y la otra
            copia sigue en tu Drive, en la carpeta «Spitifo», por si la quieres borrar.
          </>
        ) : (
          "La carpeta vieja está en la papelera de Drive durante 30 días."
        )}
      </p>
    );
    actions = button("Entendido", onDismiss);
  } else if (bad) {
    const left = total - moved;
    mark = "!";
    title = "No se pudo terminar";
    body = (
      <p>
        {merge.error === "offline"
          ? `Se perdió la conexión con Drive a mitad. Lo ya movido está a salvo y no hay nada repetido.${
              left > 0 ? ` ${left === 1 ? "Falta" : "Faltan"} ${plural(left, "archivo")}.` : ""
            }`
          : RETRY_TEXT}
      </p>
    );
    actions = button("Seguir juntando", onStart);
  } else if (asking) {
    title = "¿Juntar las dos carpetas?";
    body = (
      <>
        <p>
          Se moverá todo a la carpeta que ya usas. No se borra nada: la carpeta vieja, vacía, irá a la papelera de
          Drive, donde puedes recuperarla durante 30 días.
        </p>
        <p>Antes, abre spitifo en tus otros dispositivos para que se actualicen.</p>
      </>
    );
    actions = (
      <>
        {button("Juntar", onStart)}
        {button("Ahora no", () => setAsking(false), "ghost")}
      </>
    );
  } else {
    const one = /^1 \S+$/.test(counts);
    title = "Tienes dos carpetas «Spitifo» en Drive";
    body = (
      <p>
        {counts ? (
          <>
            Parte de tu música está en una carpeta que este dispositivo ya no usa: <b>{counts}</b> no se{" "}
            {one ? "ve" : "ven"} aquí.
          </>
        ) : (
          "Hay otra carpeta con archivos que este dispositivo ya no usa."
        )}{" "}
        Puedes juntarlo todo en una sola carpeta.
      </p>
    );
    actions = button("Juntar carpetas", () => setAsking(true));
  }
  return (
    <div className={bad ? "merge merge--bad" : "merge"} role={bad && "alert"}>
      <h3>
        {mark && <span aria-hidden="true">{mark}</span>}
        {title}
      </h3>
      {body}
      {actions && <div className="merge__acts">{actions}</div>}
    </div>
  );
}

/* Cuerpo de la seccion Almacenamiento. Era un <dialog>; ahora es una seccion
   normal de Ajustes, asi que no abre ni cierra nada: solo se carga cuando la
   pantalla esta activa y deja de sondear cuando se sale. */
export default function StorageSettings({ active, onChanged }) {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [authUrl, setAuthUrl] = useState(null);
  /* Guardar el proveedor no puede ser optimista (depende de que el backend lo
     confirme): un spinner de 16 px dentro de la propia tarjeta, no solo
     cursor:progress (invisible al tacto). */
  const [switching, setSwitching] = useState(null);
  /* La operacion de Drive en curso, entera (tambien la relectura de despues del
     POST, con `busy` ya en false): spinner en su boton y ningun toque mas. */
  const [driveWait, setDriveWait] = useState(null);
  const driveTaken = useRef(false);
  const onDrive = async (kind, work) => {
    if (driveTaken.current) return;
    driveTaken.current = true;
    setDriveWait(kind);
    try {
      await work();
    } finally {
      driveTaken.current = false;
      setDriveWait(null);
    }
  };

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API}/storage`, patience());
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      setInfo(d);
      lastKnown(d.active);
      setErr(null);
    } catch (e) {
      setErr(fetchErr(e, "No se pudo leer dónde está tu biblioteca."));
    }
  }, []);

  /* Al entrar a Ajustes se lee el estado real; no al montar, porque la
     pantalla se queda montada entre aperturas. */
  useEffect(() => {
    if (active) load();
  }, [active, load]);

  /* Mientras el sign-in esta pendiente se sondea; al conectar, la biblioteca
     cambia sola en el backend y la app tiene que recargarla. Con la pestana
     tapada o la pantalla apagada no se hace trabajo de red (ver
     shared/screenState.js); al volver, el siguiente tick lo reanuda. */
  const pending = info?.connect?.state === "pending";
  const wasPending = useRef(false);
  const mergeState = info?.merge?.state;
  const polling = pending || mergeState === "running";
  useEffect(() => {
    if (!active || !polling) return undefined;
    const t = setInterval(() => {
      if (!isBackgrounded()) load();
    }, 1500);
    return () => clearInterval(t);
  }, [active, polling, load]);
  /* Al juntarse las carpetas aparece lo que faltaba: se relee la biblioteca. */
  const unmerged = useRef(false);
  useEffect(() => {
    if (mergeState === "done" && unmerged.current) onChanged({ sameStorage: true });
    if (mergeState) unmerged.current = mergeState !== "done";
  }, [mergeState, onChanged]);
  /* El ultimo estado visto del flujo: un consentimiento que llega tarde (tras
     cancelar, o con la pantalla cerrada) lo pasa a "connected" sin que se haya
     visto "pending", y la biblioteca de la cuenta nueva tambien hay que
     recargarla. */
  const lastState = useRef(null);
  useEffect(() => {
    const state = info?.connect?.state;
    const late = lastState.current !== null && lastState.current !== "connected" && state === "connected";
    if ((wasPending.current && !pending) || late) {
      setAuthUrl(null);
      if (state === "connected") onChanged();
    }
    wasPending.current = pending;
    if (info) lastState.current = state ?? "idle";
  }, [pending, info, onChanged]);

  const post = useCallback(
    async (path, body) => {
      setBusy(true);
      setErr(null);
      try {
        const r = await fetch(`${API}/storage/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {}),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          setErr(
            d.code === "not_configured"
              ? "Google Drive no está disponible en esta versión."
              : RETRY_TEXT
          );
          return null;
        }
        return d;
      } catch (e) {
        setErr(fetchErr(e, RETRY_TEXT));
        return null;
      } finally {
        setBusy(false);
      }
    },
    []
  );

  const google = info?.providers?.find((p) => p.id === "google");
  const activeProvider = info?.active;
  const shown = info ? activeProvider : lastKnown();
  const locked = Boolean(info?.override);
  /* En Android el sign-in lo hace el shell nativo, no el navegador: el backend
     lo dice (`connect_via`) y el puente lo inyecta MainActivity. Si el puente
     no esta, se cae al camino de siempre (link) en vez de quedarse esperando. */
  const viaAndroid =
    info?.connect_via === "android" &&
    typeof window.SpitifoAndroid?.connectDrive === "function";

  const pickLocal = async () => {
    if (activeProvider === "local" || locked) return;
    setSwitching("local");
    try {
      if (await post("use", { provider: "local" })) {
        await load();
        onChanged();
      }
    } finally {
      setSwitching(null);
    }
  };

  const pickDrive = async () => {
    if (!google?.configured || locked || pending) return;
    /* En Android "conectado" es solo una marca persistida: el token vive en
       memoria y puede faltar (caducado, revocado). Pasar siempre por el sign-in
       nativo no cuesta nada si el permiso ya existe (silencioso, ~100 ms) y es
       la unica salida de un 503 reconnect_required. */
    if (google.connected && !viaAndroid) {
      if (activeProvider === "google") return;
      setSwitching("google");
      try {
        if (await post("use", { provider: "google" })) {
          await load();
          onChanged();
        }
      } finally {
        setSwitching(null);
      }
      return;
    }
    const d = await post("connect", { provider: "google" });
    if (d) {
      /* Un token silencioso puede llegar antes del proximo load() y `pending`
         no llegar a pintarse: se marca aca para que el paso a "connected"
         recargue la biblioteca igual. */
      wasPending.current = true;
      if (viaAndroid) window.SpitifoAndroid.connectDrive();
      else setAuthUrl(d.auth_url);
      await load();
    }
  };

  const cancel = async () => {
    await post("connect/cancel");
    setAuthUrl(null);
    load();
  };

  const disconnect = async () => {
    // Con el disco local activo, desconectar Drive no cambia de almacenamiento.
    const sameStorage = activeProvider !== "google";
    if (await post("disconnect", { provider: "google" })) {
      await load();
      onChanged({ sameStorage });
    }
  };

  const onMerge = (path) => onDrive("merge", async () => (await post(path)) && load());

  const connectErr = connectErrorText(info?.connect?.error);
  const deviceIcon = IS_ANDROID ? "DeviceMobile" : "Laptop";

  if (!info && !err) {
    return (
      <div className="store">
        {lead}
        <SettingsSkeleton label="Comprobando almacenamiento…" />
      </div>
    );
  }

  const sub = driveSub(info, { pending, viaAndroid });
  const spinning = <Icon name="ArrowClockwise" size="sm" className="spin" />;
  const saving = (
    <span className="store__state">
      {spinning}
      Guardando…
    </span>
  );
  const driveBusy = busy || Boolean(driveWait);

  let driveSubNode = sub.text;
  if (switching === "google") {
    driveSubNode = saving;
  } else if (driveWait === "pick" || sub.state) {
    driveSubNode = (
      <span className="store__state">
        {driveWait === "pick" ? (
          wheel
        ) : sub.state === "pending" ? (
          spinning
        ) : (
          <span className="store__dot" aria-hidden="true" />
        )}
        {sub.text}
      </span>
    );
  }
  const localSubNode = switching === "local" ? saving : "Sin conexión, solo aquí";

  return (
    <div className="store">
      {lead}

      <div className="store__opts" role="radiogroup" aria-label={WHERE} onKeyDown={(e) => radioKeys(e, false)}>
        <button
          type="button"
          role="radio"
          aria-checked={shown === "local"}
          tabIndex={shown === "google" ? -1 : 0}
          aria-busy={switching === "local" || undefined}
          className="store__opt"
          onClick={pickLocal}
          disabled={busy}
        >
          <Icon name={deviceIcon} size="lg" className="store__icon" />
          <span>
            <span className="store__name">Este dispositivo</span>
            <span className="store__sub">{localSubNode}</span>
          </span>
          <span className="store__radio" aria-hidden="true" />
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={shown === "google"}
          tabIndex={shown === "google" ? 0 : -1}
          aria-disabled={!google?.configured || undefined}
          aria-busy={switching === "google" || driveWait === "pick" || undefined}
          className="store__opt"
          onClick={() => onDrive("pick", pickDrive)}
          disabled={driveBusy}
        >
          <Icon name="Cloud" size="lg" className="store__icon" />
          <span>
            <span className="store__name">Google Drive</span>
            <span className="store__sub">{driveSubNode}</span>
          </span>
          <span className="store__radio" aria-hidden="true" />
        </button>
      </div>

      {pending && (
        <p className="settings__note">
          {viaAndroid
            ? "Esperando a Google…"
            : "Termina de iniciar sesión en el navegador."}{" "}
          {!viaAndroid && authUrl && (
            <a href={authUrl} target="_blank" rel="noreferrer">
              Abrir de nuevo
            </a>
          )}
          <button type="button" className="settings__act" onClick={cancel}>
            Cancelar
          </button>
        </p>
      )}

      {activeProvider === "google" && <QuotaBar quota={info?.quota} />}

      {activeProvider === "google" && info.merge && (
        <MergeNotice
          merge={info.merge}
          busy={driveBusy}
          onStart={() => onMerge("merge")}
          onDismiss={() => onMerge("merge/dismiss")}
        />
      )}

      {locked && (
        <p className="settings__note">
          La ubicación de tu música la fijó quien configuró la app. No se puede cambiar desde aquí.
        </p>
      )}
      {/* Sin estado leido, el error es de la carga: se puede reintentar. */}
      {!info && err ? (
        <RetryError text={shown ? `${err} Se marca el último sitio conocido.` : err} onRetry={load} />
      ) : (
        (err || connectErr) && (
          <p className="settings__err" role="alert">
            {err || connectErr}
          </p>
        )
      )}

      {google?.connected && !locked && (
        <p className="settings__note">
          <button
            type="button"
            className="settings__act settings__act--bad"
            onClick={() => onDrive("disconnect", disconnect)}
            disabled={driveBusy}
            aria-busy={driveWait === "disconnect" || undefined}
          >
            <span className="store__state">
              {driveWait === "disconnect" && wheel}
              Desconectar Google Drive
            </span>
          </button>
        </p>
      )}
    </div>
  );
}
