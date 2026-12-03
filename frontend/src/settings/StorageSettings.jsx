import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.jsx";
import { API, fetchErr } from "../shared/api.js";
import { connectErrorText, driveSub } from "./storageInfo.js";
import { isBackgrounded } from "../shared/screenState.js";
import QuotaBar from "./QuotaBar.jsx";
import SettingsSkeleton from "./SettingsSkeleton.jsx";
import RetryError from "./RetryError.jsx";

const IS_ANDROID = /android/i.test(navigator.userAgent);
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
      const r = await fetch(`${API}/storage`);
      if (!r.ok) throw new Error(String(r.status));
      setInfo(await r.json());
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
  useEffect(() => {
    if (!active || !pending) return undefined;
    const t = setInterval(() => {
      if (!isBackgrounded()) load();
    }, 1500);
    return () => clearInterval(t);
  }, [active, pending, load]);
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
              : "No se pudo completar. Vuelve a intentarlo."
          );
          return null;
        }
        return d;
      } catch (e) {
        setErr(fetchErr(e, "No se pudo completar. Vuelve a intentarlo."));
        return null;
      } finally {
        setBusy(false);
      }
    },
    []
  );

  const google = info?.providers?.find((p) => p.id === "google");
  const activeProvider = info?.active;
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

  const connectErr = connectErrorText(info?.connect?.error);
  const deviceIcon = IS_ANDROID ? "DeviceMobile" : "Laptop";

  if (!info && !err) {
    return (
      <div className="store">
        <p className="settings__lead">¿Dónde guardas tu música?</p>
        <SettingsSkeleton label="Comprobando almacenamiento…" />
      </div>
    );
  }

  const sub = driveSub(info, { pending, viaAndroid });
  const wheel = <span className="sp" aria-hidden="true" />;

  let driveSubNode = sub.text;
  if (switching === "google") {
    driveSubNode = (
      <span className="store__state">
        <Icon name="ArrowClockwise" size="sm" className="spin" />
        Guardando…
      </span>
    );
  } else if (driveWait === "pick" || sub.state) {
    driveSubNode = (
      <span className="store__state">
        {driveWait === "pick" ? (
          wheel
        ) : sub.state === "pending" ? (
          <Icon name="ArrowClockwise" size="sm" className="spin" />
        ) : (
          <span className="store__dot" aria-hidden="true" />
        )}
        {sub.text}
      </span>
    );
  }
  const localSubNode =
    switching === "local" ? (
      <span className="store__state">
        <Icon name="ArrowClockwise" size="sm" className="spin" />
        Guardando…
      </span>
    ) : (
      "Sin conexión, solo aquí"
    );

  return (
    <div className="store">
      <p className="settings__lead">¿Dónde guardas tu música?</p>

      <div className="store__opts" role="radiogroup" aria-label="Dónde guardas tu música">
        <button
          type="button"
          role="radio"
          aria-checked={activeProvider === "local"}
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
          aria-checked={activeProvider === "google"}
          aria-disabled={!google?.configured || undefined}
          aria-busy={switching === "google" || driveWait === "pick" || undefined}
          className="store__opt"
          onClick={() => onDrive("pick", pickDrive)}
          disabled={busy || Boolean(driveWait)}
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

      {locked && (
        <p className="settings__note">
          La ubicación de tu música la fijó quien configuró la app. No se puede cambiar desde aquí.
        </p>
      )}
      {/* Sin estado leido, el error es de la carga: se puede reintentar. */}
      {!info && err ? (
        <RetryError text={err} onRetry={load} />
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
            disabled={busy || Boolean(driveWait)}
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
