import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { API, JSON_HEADERS } from "../shared/api.js";
import { usePc } from "../shared/viewport.js";
import { useNav } from "../app/useNav.js";
import Sheet from "../shared/Sheet.jsx";
import { requestSearch } from "../download/searchRequest.js";
import { saved, useSaved } from "../listen/saved.js";
import { playlists } from "../listen/playlists.js";
import { imports, progressOf, useImports } from "./importStore.js";
import ImportStrip from "./ImportStrip.jsx";
import { Icon } from "./icons.jsx";
import { ACCEPT, ORDER, SERVICES, countsText, dateText, errorText, nf, ofDate, serviceName } from "./services.js";
import "./importFlow.css";

/* ---------------------------------------------------------------------------
   TRAER TU MÚSICA DE OTRA APP (T115)

   Subvista de Ajustes en su propio chunk, como «Buscar portadas». Pantallas:
   inicio (servicios e importaciones), pasos de un servicio con el archivo,
   leyendo, vista previa y resultado. Todo entra en la biblioteca al pulsar
   «Traer»; los datos y las carátulas se completan solos después. El archivo
   se lee en el backend y se borra al acabar de leerlo: no se sube a ningún
   sitio de fuera. Los textos son los de la maqueta aprobada.
   ------------------------------------------------------------------------- */

const SHOWN_MISSING = 3;

function Head({ title, back, backLabel }) {
  return (
    <header className="imp__head">
      <button type="button" className="settings__back cbtn cbtn--soft cbtn--l"
        aria-label={`Volver a ${backLabel}`} title={`Volver a ${backLabel}`} onClick={back}>
        <Icon name="CaretLeft" size="md" />
      </button>
      <h1 className="imp__h1" tabIndex={-1}>{title}</h1>
    </header>
  );
}

/* Un paso con <b>: el texto es nuestro (services.js), nunca del archivo. */
const Rich = ({ html }) => <span dangerouslySetInnerHTML={{ __html: html }} />;

async function readFile(service, file, session) {
  const qs = new URLSearchParams({ service, name: file.name || "archivo" });
  if (session) qs.set("session", session);
  let r;
  try {
    r = await fetch(`${API}/import/read?${qs}`, { method: "POST", body: file });
  } catch {
    return { error: { code: "red" } };
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return { error: { code: d.code || "danado", detected: d.detected } };
  return { preview: d };
}

export default function ImportFlow({ onClose, start = null }) {
  const pc = usePc();
  const nav = useNav();
  const [screen, setScreen] = useState(start ? "resultado" : "hub");
  const [svc, setSvc] = useState("spotify");
  const [files, setFiles] = useState([]);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [reading, setReading] = useState({ i: 0, n: 0 });
  const [pick, setPick] = useState(null);
  const [batchId, setBatchId] = useState(start);
  const [ask, setAsk] = useState(null);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const input = useRef(null);
  const root = useRef(null);
  const { batches } = useImports();

  useEffect(() => {
    imports.refresh();
  }, []);
  useEffect(() => {
    if (!note) return undefined;
    const t = setTimeout(() => setNote(""), 3200);
    return () => clearTimeout(t);
  }, [note]);
  /* Al cambiar de pantalla, el foco va al título (teclado y lector). */
  useEffect(() => {
    root.current?.querySelector(".imp__h1")?.focus({ preventScroll: true });
    root.current?.scrollIntoView?.({ block: "start" });
  }, [screen]);

  const go = (next) => {
    setDrag(false);
    setScreen(next);
  };
  const chooseService = (id) => {
    setSvc(id);
    setError(null);
    go("pasos");
  };

  const read = async (list, service = svc) => {
    const chosen = [...(list || [])].filter(Boolean);
    if (!chosen.length) return;
    setFiles(chosen);
    setError(null);
    setReading({ i: 1, n: chosen.length });
    go("leyendo");
    let session = null;
    let last = null;
    for (let i = 0; i < chosen.length; i += 1) {
      setReading({ i: i + 1, n: chosen.length });
      const out = await readFile(service, chosen[i], session);
      if (out.error) {
        setError({ ...out.error, file: chosen[i].name });
        go("pasos");
        return;
      }
      last = out.preview;
      session = last.session;
    }
    setPreview(last);
    setPick({
      likes: last.likes > 0,
      lists: last.lists.length > 0,
      albums: last.albums > 0,
      artists: last.artists > 0,
      on: last.lists.map(() => true),
    });
    go("vista");
  };

  const retryAs = (service) => {
    setSvc(service);
    read(files, service);
  };

  const commit = async () => {
    if (!preview || busy) return;
    setBusy(true);
    const lists = pick.lists ? preview.lists.filter((_, i) => pick.on[i]).map((l) => l.index) : [];
    let r;
    let d = {};
    try {
      r = await fetch(`${API}/import/commit`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          session: preview.session, likes: pick.likes, lists,
          albums: pick.albums, artists: pick.artists,
        }),
      });
      d = await r.json().catch(() => ({}));
    } catch {
      r = null;
    }
    setBusy(false);
    if (!r?.ok) {
      setError({ code: d.code || (r ? "danado" : "red"), file: files[0]?.name });
      go("pasos");
      return;
    }
    if (d.songs?.length) saved.restore(d.songs);
    playlists.load(true);
    setBatchId(d.batch);
    imports.started();
    go("resultado");
  };

  const pickFiles = () => input.current?.click();
  const fileInput = (
    <input ref={input} type="file" hidden accept={ACCEPT} multiple={Boolean(SERVICES[svc].multiple)}
      onChange={(e) => {
        const list = [...e.target.files];
        e.target.value = "";
        read(list);
      }} />
  );

  let body;
  if (screen === "hub") body = <Hub batches={batches} onService={chooseService} onAsk={setAsk} onClose={onClose}
    onOpen={(id) => { setBatchId(id); go("resultado"); }} />;
  else if (screen === "pasos") {
    body = (
      <Steps svc={svc} pc={pc} drag={drag} error={error} onBack={() => go("hub")}
        onService={(id) => { setSvc(id); setError(null); }}
        onPick={pickFiles} onRetryAs={retryAs}
        onLibrary={() => { onClose?.(); nav.goTab("listen", { root: true }); }}
        dropProps={pc ? {
          onDragOver: (e) => { e.preventDefault(); if (!drag) setDrag(true); },
          onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDrag(false); },
          onDrop: (e) => { e.preventDefault(); setDrag(false); read(e.dataTransfer?.files); },
        } : {}}
      />
    );
  } else if (screen === "leyendo") {
    body = (
      <>
        <Head title="Leyendo el archivo" back={() => go("pasos")} backLabel={`Desde ${serviceName(svc)}`} />
        <div className="imp__card imp__reading" role="status">
          <span className="imp__spin" aria-hidden="true" />
          <b>Leyendo {files.length > 1 ? `${reading.i} de ${reading.n} archivos` : files[0]?.name}</b>
          <span className="imp__cap">Buscamos tus me gusta, listas, álbumes y artistas. Tarda unos segundos.</span>
        </div>
      </>
    );
  } else if (screen === "vista") {
    body = <Preview svc={svc} files={files} preview={preview} pick={pick} setPick={setPick} busy={busy}
      onBack={() => go("pasos")} onCommit={commit} pc={pc} />;
  } else {
    body = (
      <Result batch={batches.find((b) => b.id === batchId) || batches[0]} onBack={() => go("hub")}
        onLibrary={() => { onClose?.(); nav.goTab("listen", { root: true }); }}
        onSearch={(q) => {
          onClose?.();
          requestSearch(q);
          nav.goTab("search", { root: true });
        }}
        onNote={setNote} />
    );
  }

  const asked = ask && batches.find((b) => b.id === ask);
  return (
    <div className={cx("settings imp", pc && "imp--pc")} ref={root}>
      {fileInput}
      {body}
      {asked && (
        <DeleteSheet batch={asked} onClose={() => setAsk(null)} onDone={(msg) => {
          setAsk(null);
          setNote(msg);
        }} />
      )}
      {note && <p className="imp__toast" role="status">{note}</p>}
    </div>
  );
}

function Hub({ batches, onService, onAsk, onOpen, onClose }) {
  return (
    <>
      <Head title="Trae tu música" back={onClose} backLabel="Ajustes" />
      <ImportStrip onOpen={onOpen} />
      <div className="imp__safe">
        <Icon name="ShieldCheck" size="lg" />
        <div>
          <b>Tu cuenta no corre ningún riesgo</b>
          <p>spitifo no entra en tu cuenta ni se conecta con la otra app. Tú descargas tus datos desde su web oficial y se los das a spitifo, que los lee en este dispositivo.</p>
        </div>
      </div>
      <p className="imp__mut">Se traen tus me gusta, tus listas, tus álbumes guardados y los artistas que sigues. El historial de escucha no se importa.</p>
      <h2 className="imp__h2">¿De dónde vienes?</h2>
      <div className="imp__svcs">
        {ORDER.map((id) => (
          <button key={id} type="button" className="imp__svc" onClick={() => onService(id)}>
            <span className="imp__ic"><Icon name={SERVICES[id].icon} size="lg" /></span>
            <span className="imp__tx"><b>{SERVICES[id].name}</b><span>{SERVICES[id].sub}</span></span>
            <Icon name="CaretRight" size="md" className="imp__go" />
          </button>
        ))}
      </div>
      <h2 className="imp__h2">Tus importaciones</h2>
      {batches.length ? batches.map((b) => {
        const running = b.progress && progressOf([b]).active;
        return (
          <div key={b.id} className="imp__row">
            <span className="imp__ic"><Icon name={SERVICES[b.service]?.icon || "MusicNotes"} size="md" /></span>
            <button type="button" className="imp__tx imp__rowbtn" onClick={() => onOpen(b.id)}>
              <b>{serviceName(b.service)} · {dateText(b.created_at)}</b>
              <span>{countsText(b.counts)}</span>
              {running && (
                <span className="imp__run">Completando datos: {nf(b.progress.done)} de {nf(b.progress.total)}</span>
              )}
            </button>
            <button type="button" className="imp__ibtn"
              aria-label={`Borrar la importación de ${serviceName(b.service)} ${ofDate(b.created_at)}`}
              onClick={() => onAsk(b.id)}>
              <Icon name="Trash" size="md" />
            </button>
          </div>
        );
      }) : (
        <div className="imp__empty">Aún no has traído nada. Lo que importes aparecerá aquí, con su fecha, y podrás borrarlo entero si cambias de idea.</div>
      )}
    </>
  );
}

function Steps({ svc, pc, drag, error, onBack, onService, onPick, onRetryAs, onLibrary, dropProps }) {
  const s = SERVICES[svc];
  const err = error && errorText(error.code, svc, error.detected);
  return (
    <>
      <Head title={`Desde ${s.name}`} back={onBack} backLabel="Trae tu música" />
      <div className="chips imp__chips" role="group" aria-label="Servicio">
        {ORDER.map((id) => (
          <button key={id} type="button" className={cx("chip", id === svc && "is-on")}
            aria-pressed={id === svc} onClick={() => onService(id)}>
            <Icon name={SERVICES[id].icon} size="sm" /> {SERVICES[id].name}
          </button>
        ))}
      </div>
      <div className="imp__card">
        <h2 className="imp__h2 imp__h2--in">1. Pide tus datos</h2>
        {s.routes.map((r, ri) => (
          <div key={ri}>
            {r.title && (
              <p className="imp__route">{r.title}{r.tag && <span className="imp__tag">{r.tag}</span>}</p>
            )}
            <ol className="imp__steps">
              {r.steps.map(([text, link], i) => (
                <li key={i}>
                  <div>
                    <Rich html={text} />
                    {link && (
                      <>
                        <br />
                        <a className="imp__ext" href={`https://${link[0]}`} target="_blank" rel="noopener noreferrer">
                          <Icon name="ArrowSquareOut" size="sm" /> {link[1]}
                        </a>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </div>
        ))}
        {s.warn && <div className="imp__warn"><Icon name="Warning" size="md" /><span>{s.warn}</span></div>}
        {s.note && <p className="imp__cap imp__note">{s.note}</p>}
        <div className="imp__meta">
          <span className="imp__pill"><Icon name="Clock" size="sm" /> {s.time}</span>
          <span className="imp__pill"><Icon name="ShieldCheck" size="sm" /> Sin contraseña</span>
        </div>
      </div>
      <h2 className="imp__h2">2. Elige el archivo</h2>
      {err ? (
        <div className="imp__err" role="alert">
          <span className={cx("imp__eic", err.tone && `is-${err.tone}`)}><Icon name={err.icon} size="lg" /></span>
          {error.file && <span className="imp__fname"><Icon name="FileZip" size="sm" /> {error.file}</span>}
          <h3>{err.title}</h3>
          <p><Rich html={err.text} /></p>
          <div className="imp__acts">
            {err.retryAs && (
              <button type="button" className="settings__btn settings__btn--acc" data-autofocus
                onClick={() => onRetryAs(err.retryAs)}>
                Importar como {err.retryAs === "other" ? "otra app" : serviceName(err.retryAs)}
              </button>
            )}
            {err.site && (
              <a className="settings__btn settings__btn--acc" href={err.site[0]} target="_blank" rel="noopener noreferrer">
                <Icon name="ArrowSquareOut" size="sm" /> {err.site[1]}
              </a>
            )}
            {err.library && (
              <button type="button" className="settings__btn settings__btn--soft" onClick={onLibrary}>Ir a Tu biblioteca</button>
            )}
            <button type="button" className={cx("settings__btn", err.retryAs || err.site || err.library ? "settings__btn--ghost" : "settings__btn--acc")}
              onClick={onPick}>
              Elegir otro archivo
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={cx("imp__drop", drag && "is-over")} {...dropProps}>
            <Icon name={svc === "other" ? "FileCsv" : "FileZip"} size="xl" />
            {pc ? (
              <>
                <b>{drag ? "Suelta el archivo aquí" : `Arrastra aquí ${s.drop}`}</b>
                <span className="imp__cap">o</span>
                <button type="button" className="settings__btn settings__btn--soft" onClick={onPick}>Elegir el archivo</button>
              </>
            ) : (
              <>
                <b>¿Ya tienes {s.drop}?</b>
                <span className="imp__cap">Lo encontrarás en la carpeta Descargas.</span>
                <button type="button" className="settings__btn settings__btn--acc" onClick={onPick}>Elegir el archivo</button>
              </>
            )}
            <span className="imp__cap">Acepta {s.accept}. No hace falta descomprimirlo.</span>
          </div>
          <p className="imp__cap imp__lock"><Icon name="LockSimple" size="sm" /> El archivo se lee aquí y no se sube a ningún sitio.</p>
        </>
      )}
      <p className="imp__cap imp__foot">¿Aún no te ha llegado? Puedes cerrar esto. Cuando tengas el archivo, vuelve desde Ajustes › Biblioteca.</p>
    </>
  );
}

function Preview({ svc, files, preview, pick, setPick, busy, onBack, onCommit, pc }) {
  const p = preview;
  const nLists = pick.lists ? pick.on.filter(Boolean).length : 0;
  const any = pick.likes || (pick.lists && nLists > 0) || pick.albums || pick.artists;
  /* Canciones que entran: las de me gusta y las de las listas marcadas. */
  const songs = (pick.likes ? p.likes : 0) +
    (pick.lists ? p.lists.reduce((n, l, i) => n + (pick.on[i] ? l.songs : 0), 0) : 0);
  const set = (k, v) => setPick((cur) => ({
    ...cur, [k]: v, ...(k === "lists" && v && !cur.on.some(Boolean) ? { on: cur.on.map(() => true) } : {}),
  }));
  const opt = (k, icon, n, label, sub) => (
    <label className={cx("imp__opt", !n && "is-none")}>
      <input type="checkbox" checked={pick[k]} disabled={!n} onChange={(e) => set(k, e.target.checked)} />
      <span className="imp__box"><Icon name="Check" size="sm" /></span>
      <span className="imp__oico"><Icon name={icon} size="lg" /></span>
      <span className="imp__n">{nf(n)}</span>
      <span className="imp__l">{label}</span>
      <span className="imp__s">{sub}</span>
    </label>
  );
  const fname = files.length > 1 ? `${files.length} archivos` : files[0]?.name;
  const label = !any ? "Traer" : songs ? `Traer ${nf(songs)} canciones${(pick.albums && p.albums) || (pick.artists && p.artists) ? " y más" : ""}` : "Traer álbumes y artistas";
  return (
    <>
      <Head title="Esto es lo que hemos encontrado" back={onBack} backLabel={`Desde ${serviceName(svc)}`} />
      <p className="imp__mut">En <b className="imp__ink">{fname}</b>, de {serviceName(svc)}. Marca lo que quieres traer.</p>
      <div className="imp__found" role="group" aria-label="Qué traer">
        {opt("likes", "Heart:fill", p.likes, "Me gusta", "canciones")}
        {opt("lists", "Playlist", p.lists.length, "Listas", `${nf(p.list_songs)} canciones`)}
        {opt("albums", "Disc", p.albums, "Álbumes", "guardados")}
        {opt("artists", "MicrophoneStage", p.artists, "Artistas", "que sigues")}
      </div>
      {p.lists.length > 0 && (
        <details className="imp__plist">
          <summary>Elegir listas ({nLists} de {p.lists.length}) <Icon name="CaretRight" size="md" /></summary>
          {p.lists.map((l, i) => (
            <label key={l.index} className="imp__prow">
              <input type="checkbox" checked={pick.lists && pick.on[i]} disabled={!pick.lists}
                onChange={(e) => setPick((cur) => ({ ...cur, on: cur.on.map((v, j) => (j === i ? e.target.checked : v)) }))} />
              <span>{l.name}<br /><small>{nf(l.songs)} canciones</small></span>
              {l.rename && <em>Se llamará «{l.rename}»</em>}
            </label>
          ))}
        </details>
      )}
      <ul className="imp__facts">
        {p.in_library > 0 && <li><Icon name="Check" size="sm" /> {nf(p.in_library)} canciones ya están en tu biblioteca: no se duplican.</li>}
        {(p.local > 0 || p.podcasts > 0) && (
          <li><Icon name="Info" size="sm" /> {[
            p.local && `${nf(p.local)} ${p.local === 1 ? "archivo local" : "archivos locales"}`,
            p.podcasts && `${nf(p.podcasts)} ${p.podcasts === 1 ? "episodio" : "episodios"} de pódcast`,
          ].filter(Boolean).join(" y ")} no se pueden traer.</li>
        )}
        <li><Icon name="Info" size="sm" /> Tu historial de escucha no se importa.</li>
      </ul>
      <div className="imp__eta">
        <Icon name="Lightning" size="lg" />
        <div>
          <b>{any ? "Aparecerá todo al momento" : "Marca algo para traer"}</b>
          <span>{any ? "Todo entra ya en tu biblioteca y puedes escuchar cualquier canción desde ahora. Las carátulas y los datos que falten se completan solos después; con muchas canciones puede tardar un rato." : "No has marcado nada todavía."}</span>
        </div>
      </div>
      <div className={cx("imp__sticky", pc && "is-pc")}>
        <button type="button" className="settings__btn settings__btn--acc imp__full" disabled={!any || busy} onClick={onCommit}>
          {busy ? "Trayendo…" : label}
        </button>
      </div>
    </>
  );
}

function Result({ batch, onBack, onLibrary, onSearch, onNote }) {
  const byId = useSaved((s) => s.byId);
  const id = batch?.id;
  const finished = batch && !(batch.progress && progressOf([batch]).active);
  const svc = batch?.service;
  const c = batch?.counts || {};
  const [answered, setAnswered] = useState({});
  const { doubts, missing, total } = useMemo(() => {
    const d = [];
    const m = [];
    let n = 0;
    for (const s of byId.values()) {
      if (s?.imp?.batch !== id) continue;
      n += 1;
      if (s.imp.meta === "doubt" && s.imp.cand) d.push(s);
      if (s.imp.src === "none" && !s.imp.stream) m.push(s);
    }
    return { doubts: d, missing: m, total: n };
  }, [byId, id]);

  useEffect(() => {
    if (finished && id && !batch.seen) {
      fetch(`${API}/import/seen`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ batch: id }) })
        .then(() => imports.refresh()).catch(() => {});
    }
  }, [finished, id, batch?.seen]);

  if (!batch) {
    return (
      <>
        <Head title="Ya está en tu biblioteca" back={onBack} backLabel="Trae tu música" />
        <div className="imp__card imp__reading" role="status"><span className="imp__spin" aria-hidden="true" /></div>
      </>
    );
  }
  const answer = async (song, yes) => {
    setAnswered((a) => ({ ...a, [song.id]: true }));
    const r = await fetch(`${API}/import/answer`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ id: song.id, yes }),
    }).catch(() => null);
    const d = r?.ok ? await r.json().catch(() => ({})) : {};
    if (d.song) saved.restore([d.song]);
    onNote(yes ? "Añadida a tu biblioteca." : "Pasa a «Sin encontrar»: podrás buscarla a mano.");
  };
  const retry = async () => {
    await fetch(`${API}/import/retry`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ batch: id }) }).catch(() => {});
    imports.started();
    onNote("Las buscaremos otra vez en segundo plano.");
  };
  const open = doubts.filter((s) => !answered[s.id]);
  return (
    <>
      <Head title="Ya está en tu biblioteca" back={onBack} backLabel="Trae tu música" />
      <div className="imp__done">
        <span className="imp__badge"><Icon name="Check" size="lg" /></span>
        <div>
          <p className="imp__big">{nf(total || c.songs || 0)} <small>canciones</small></p>
          <p className="imp__cap">Tu música de {serviceName(svc)} ya está aquí y puedes escucharla desde ahora.</p>
        </div>
      </div>
      <ImportStrip here />
      <div className="imp__dest">
        {c.likes > 0 && (
          <button type="button" onClick={onLibrary}>
            <span className="imp__ic is-heart"><Icon name="Heart:fill" size="md" /></span>
            <span className="imp__tx"><b>{nf(c.likes)} me gusta</b><span>En tus canciones guardadas</span></span>
            <Icon name="CaretRight" size="md" />
          </button>
        )}
        {c.lists > 0 && (
          <button type="button" onClick={onLibrary}>
            <span className="imp__ic"><Icon name="Playlist" size="md" /></span>
            <span className="imp__tx"><b>{nf(c.lists)} {c.lists === 1 ? "lista nueva" : "listas nuevas"}</b><span>En Tus listas</span></span>
            <Icon name="CaretRight" size="md" />
          </button>
        )}
        {c.albums > 0 && (
          <button type="button" onClick={onLibrary}>
            <span className="imp__ic"><Icon name="Disc" size="md" /></span>
            <span className="imp__tx"><b>{nf(c.albums)} {c.albums === 1 ? "álbum guardado" : "álbumes guardados"}</b>
              <span>{batch.albums_missing ? `En Álbumes · ${nf(batch.albums_missing)} sin encontrar` : "En Álbumes"}</span></span>
            <Icon name="CaretRight" size="md" />
          </button>
        )}
        {c.artists > 0 && (
          <button type="button" onClick={onLibrary}>
            <span className="imp__ic"><Icon name="MicrophoneStage" size="md" /></span>
            <span className="imp__tx"><b>{nf(c.artists)} {c.artists === 1 ? "artista que sigues" : "artistas que sigues"}</b><span>En Artistas</span></span>
            <Icon name="CaretRight" size="md" />
          </button>
        )}
      </div>
      {finished && open.length > 0 && (
        <>
          <div className="imp__secth"><h3>¿Es esta?</h3><span>{nf(open.length)} por revisar</span></div>
          <div className="imp__cands">
            {open.slice(0, 20).map((s) => (
              <div key={s.id} className="imp__cand">
                <span className="imp__q">En {serviceName(svc)}: <b>{s.title}</b> · {s.artist}</span>
                <div className="imp__crow">
                  <span className="imp__cover">
                    {s.imp.cand.artwork_url ? <img src={s.imp.cand.artwork_url} alt="" width="48" height="48" loading="lazy" /> : <Icon name="MusicNotes" size="md" />}
                  </span>
                  <span className="imp__tx"><b>{s.imp.cand.title}</b><span>{[s.imp.cand.artist, s.imp.cand.album].filter(Boolean).join(" · ")}</span></span>
                  <span className="imp__vchip">Parecido</span>
                </div>
                <div className="imp__ys">
                  <button type="button" className="settings__btn settings__btn--soft" onClick={() => answer(s, true)}>Sí, es esta</button>
                  <button type="button" className="settings__btn settings__btn--ghost" onClick={() => answer(s, false)}>No</button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="imp__secth">
        <h3>Sin encontrar</h3>
        <span>{missing.length ? `${nf(missing.length)} canciones${finished ? "" : " hasta ahora"}` : "Ninguna por ahora"}</span>
      </div>
      <p className="imp__cap imp__miss-note">Se quedan en tu biblioteca en gris, con su nombre, hasta que las encuentres o las quites.</p>
      {missing.length > 0 && (
        <div className="imp__rows">
          {missing.slice(0, finished ? 50 : SHOWN_MISSING).map((s) => (
            <div key={s.id} className="imp__miss">
              <span className="imp__cover"><Icon name="MusicNotes" size="md" /></span>
              <span className="imp__tx"><b>{s.title || "sin título"}</b><span>No encontrada · {s.artist}</span></span>
              <button type="button" className="imp__lbtn" aria-label={`Buscar a mano ${s.title}`}
                onClick={() => onSearch(`${s.artist} ${s.title}`.trim())}>Buscar a mano</button>
            </div>
          ))}
        </div>
      )}
      {finished && missing.length > 0 && (
        <div className="imp__acts">
          <button type="button" className="imp__lbtn" onClick={retry}><Icon name="ArrowsClockwise" size="sm" /> Buscarlas otra vez más tarde</button>
        </div>
      )}
      <div className="imp__warn imp__warn--info">
        <Icon name="Info" size="md" />
        <span>Ya puedes borrar el archivo que descargaste de {serviceName(svc)}. Contiene tu correo y otros datos de tu cuenta, y spitifo no lo necesita.</span>
      </div>
    </>
  );
}

function DeleteSheet({ batch, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  const del = async () => {
    setBusy(true);
    const r = await fetch(`${API}/import/delete`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ batch: batch.id }),
    }).catch(() => null);
    setBusy(false);
    if (!r?.ok) {
      onDone("No se pudo borrar la importación. Inténtalo otra vez.");
      return;
    }
    saved.load(true);
    playlists.load(true);
    imports.refresh();
    onDone("Importación borrada. Se quitó de tu biblioteca todo lo que trajo.");
  };
  return (
    <Sheet title={`¿Borrar la importación de ${serviceName(batch.service)} ${ofDate(batch.created_at)}?`} onClose={onClose} sm>
      <div className="imp__dlg">
        <p>Se quitará de tu biblioteca todo lo que trajo:</p>
        <ul><li>{countsText(batch.counts, { and: true })}</li></ul>
        <p>Lo que hayas añadido tú después, aunque sea de esas mismas canciones, se queda.</p>
        <div className="imp__acts">
          <button type="button" className="settings__btn settings__btn--ghost" data-autofocus onClick={onClose}>Cancelar</button>
          <button type="button" className="settings__btn imp__danger" disabled={busy} onClick={del}>Borrar importación</button>
        </div>
      </div>
    </Sheet>
  );
}
