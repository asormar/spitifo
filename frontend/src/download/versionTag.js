const REMIX = /\b(remix|rmx|edit|sped ?up|slowed|reverb|bootleg|club mix)\b/i;
const VERSION = /\b(cover|karaoke|tribute|instrumental|kidz bop|lullaby|piano version)\b/i;
export function versionTag(title = "", artist = "", query = "") {
  const text = `${title} ${artist}`, q = query.toLowerCase();
  const hit = (re) => { const m = text.match(re); return m && !q.includes(m[0].toLowerCase()); };
  if (hit(REMIX)) return "Remezcla";
  if (hit(VERSION)) return "Versión";
  return null;
}
