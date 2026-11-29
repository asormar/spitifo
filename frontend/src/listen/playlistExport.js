import { API } from "../shared/api.js";

/* PC (Tauri y navegador): el servidor pone el nombre con Content-Disposition.
   El HEAD previo detecta un 404 antes de soltar el <a download>. */
export async function downloadPlaylist(id, show) {
  const url = `${API}/playlists/${encodeURIComponent(id)}/export`;
  try {
    const res = await fetch(url, { method: "HEAD" });
    if (!res.ok) throw new Error();
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.append(a);
    a.click();
    a.remove();
  } catch {
    show?.("No se pudo exportar la lista.");
  }
}
