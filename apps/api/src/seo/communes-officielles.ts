/**
 * Référentiel officiel des communes (API Géo d'Etalab), pour rattacher chaque
 * association à SA commune, quelle que soit l'orthographe du RNA.
 *
 * Le RNA écrit la même commune de dix façons : « La    Roche-sur-Yon »,
 * « Roche-sur-Yon », « LA ROCHE-SUR-YON », « ROCHE SUR YON (LA) », « Lucon »…
 * Avant le 03/12/2026, CarteAsso publiait une page par orthographe : La Roche-sur-Yon
 * était éclatée en une douzaine de pages faibles, au lieu d'une page forte, et le nom
 * affiché pouvait être faux (« Lucon », « Les Sables-dOlonne »).
 *
 * Le fichier apps/api/data/communes-officielles.tsv est produit par
 * scripts/seo/communes_officielles.py (à relancer une fois par an).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface CommuneOfficielle {
  code: string;      // code INSEE
  dep: string;       // code département (« 85 », « 2A », « 971 »)
  nom: string;       // nom officiel (« La Roche-sur-Yon »)
  cps: string[];     // codes postaux
  lat: number | null;
  lon: number | null;
  pop: number;
}

const ARTICLES = new Set(["le", "la", "les", "l"]);

/**
 * Clé de comparaison d'un nom de commune : sans accents, sans casse, sans ponctuation,
 * sans article de tête (« La », « Les », « L' ») ni article rejeté en fin (« (LA) »),
 * « St »/« Ste » développés, « cedex » et numéros d'arrondissement retirés.
 * « La    Roche-sur-Yon », « ROCHE SUR YON (LA) » et « Roche-sur-Yon » donnent la
 * même clé « rochesuryon » ; « Les Sables-d'Olonne » et « Sables-dOlonne » aussi.
 */
export function cleCommune(s: string | null | undefined, garderArticle = false): string {
  let t = (s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/œ/g, "oe").replace(/æ/g, "ae");
  t = t.replace(/\bcedex\b.*$/, " ");
  t = t.replace(/\b\d+\s*(e|er|eme)?\b/g, " ").replace(/\barr(ondissement)?\b/g, " ");
  const mots = t.split(/[^a-z0-9]+/).filter(Boolean).map((m) => (m === "st" ? "saint" : m === "ste" ? "sainte" : m));
  if (!garderArticle && mots.length > 1 && ARTICLES.has(mots[0])) mots.shift();
  if (mots.length > 1 && ARTICLES.has(mots[mots.length - 1])) mots.pop();
  return mots.join("");
}

interface Index {
  parCode: Map<string, CommuneOfficielle>;
  parCle: Map<string, CommuneOfficielle[]>;      // clé = dep|cle(nom) — communes actuelles
  parCleAncienne: Map<string, CommuneOfficielle[]>; // dep|cle(ancien nom) -> commune nouvelle
  parCp: Map<string, CommuneOfficielle[]>;       // dep|cp
  parDep: Map<string, { cle: string; c: CommuneOfficielle }[]>; // pour la recherche par début de nom
}

// Collectivités sorties de la Guadeloupe (971) : le RNA les range encore en 971.
const DEP_VOISINS: Record<string, string[]> = { "971": ["977", "978"] };

function ajouter<T>(m: Map<string, T[]>, k: string, v: T): void {
  const l = m.get(k);
  if (l) { if (!l.includes(v)) l.push(v); } else m.set(k, [v]);
}

let index: Index | null = null;

function fichier(): string | null {
  // dist/seo/ et src/seo/ sont tous deux à deux niveaux de apps/api/.
  const candidats = [join(__dirname, "..", "..", "data", "communes-officielles.tsv"),
    join(process.cwd(), "apps", "api", "data", "communes-officielles.tsv"),
    join(process.cwd(), "data", "communes-officielles.tsv")];
  return candidats.find((p) => existsSync(p)) ?? null;
}

function charger(): Index {
  if (index) return index;
  const idx: Index = { parCode: new Map(), parCle: new Map(), parCleAncienne: new Map(), parCp: new Map(), parDep: new Map() };
  const chemin = fichier();
  if (!chemin) { index = idx; return idx; } // sans référentiel : on retombe sur l'ancien comportement
  const anciennes: string[][] = [];
  for (const ligne of readFileSync(chemin, "utf8").split(/\r?\n/)) {
    if (!ligne || ligne.startsWith("#")) continue;
    const f = ligne.split("\t");
    if (f[0] === "D") { anciennes.push(f); continue; }
    const c: CommuneOfficielle = {
      dep: f[1], code: f[2], nom: f[3], cps: f[4] ? f[4].split(",") : [],
      lat: f[5] ? Number(f[5]) : null, lon: f[6] ? Number(f[6]) : null, pop: Number(f[7]) || 0,
    };
    idx.parCode.set(c.code, c);
    // Deux clés : sans l'article (« rochesuryon ») et avec (« lislesurlasorgue »), car le
    // RNA colle souvent l'article : « LIsle-sur-la-Sorgue », « LArbresle ».
    const cle = cleCommune(c.nom);
    ajouter(idx.parCle, `${c.dep}|${cle}`, c);
    ajouter(idx.parCle, `${c.dep}|${cleCommune(c.nom, true)}`, c);
    for (const cp of c.cps) ajouter(idx.parCp, `${c.dep}|${cp}`, c);
    ajouter(idx.parDep, c.dep, { cle, c });
  }
  // Anciennes communes (fusionnées) : rattachées à la commune nouvelle du MÊME département.
  for (const f of anciennes) {
    const chef = idx.parCode.get(f[8]);
    if (!chef || chef.dep !== f[1]) continue;
    ajouter(idx.parCleAncienne, `${f[1]}|${cleCommune(f[3])}`, chef);
  }
  index = idx;
  return idx;
}

/** Choisit parmi des homonymes : celui dont un code postal correspond, sinon le plus peuplé. */
function departager(cands: CommuneOfficielle[], cp: string | null): CommuneOfficielle {
  if (cands.length === 1) return cands[0];
  const parCp = cp ? cands.filter((c) => c.cps.includes(cp)) : [];
  const pool = parCp.length ? parCp : cands;
  return pool.reduce((a, b) => (b.pop > a.pop ? b : a));
}

/**
 * Commune officielle d'une adresse du RNA (département + nom saisi + code postal).
 * Ordre : nom d'une commune actuelle, puis nom d'une ancienne commune fusionnée,
 * puis code postal s'il ne désigne qu'une commune du département. null sinon.
 */
export function communeOfficielle(dep: string, city: string | null, cp: string | null): CommuneOfficielle | null {
  for (const d of [dep, ...(DEP_VOISINS[dep] ?? [])]) {
    const c = resoudreDansDep(d, city, (cp ?? "").trim() || null);
    if (c) return c;
  }
  return null;
}

function resoudreDansDep(dep: string, city: string | null, cp: string | null): CommuneOfficielle | null {
  const idx = charger();
  const cle = cleCommune(city);
  if (cle) {
    for (const k of [cle, cleCommune(city, true)]) {
      const actuelles = idx.parCle.get(`${dep}|${k}`);
      if (actuelles?.length) return departager(actuelles, cp);
    }
    const anciennes = idx.parCleAncienne.get(`${dep}|${cle}`);
    if (anciennes?.length) return departager(anciennes, cp);
    // Commune renommée ou fusionnée en gardant son nom en tête (« Herblay » devenue
    // « Herblay-sur-Seine », « Ancenis » devenue « Ancenis-Saint-Géréon ») : nom officiel
    // qui COMMENCE par la clé, avec le même code postal, et un seul candidat.
    if (cp && cle.length >= 4) {
      const debut = (idx.parDep.get(dep) ?? []).filter((x) => x.cle.startsWith(cle) && x.c.cps.includes(cp));
      if (debut.length === 1) return debut[0].c;
    }
  }
  if (cp) {
    const parCp = idx.parCp.get(`${dep}|${cp}`);
    if (parCp?.length === 1) return parCp[0];
  }
  return null;
}

/** Distance approximative en km entre deux points (formule de haversine). */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
