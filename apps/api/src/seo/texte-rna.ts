/**
 * Rend lisibles les textes du RNA pour l'affichage (titres de page, listes, descriptions).
 *
 * Le RNA écrit tous les noms en MAJUSCULES (« NID DEVEIL ») et toutes les descriptions
 * sans accents ni apostrophes (« developper lacces a leducation »). Mesuré le 05/12/2026 :
 * 99,5 % des noms et 100 % des descriptions. Dans Google, une fiche s'affichait donc
 * « ANISSA AL CHAMS DANSE ORIENTALE » avec une description « laide a ladministration ».
 *
 *   nomLisible("NID DEVEIL")                     -> « Nid d'Éveil »
 *   texteLisible("developper lacces a leducation") -> « Développer l'accès à l'éducation »
 *
 * Le lexique (apps/api/data/mots-fr.tsv.gz) vient du dictionnaire Grammalecte, voir
 * scripts/seo/mots_francais.py. Le texte d'origine reste tel quel en base : on ne
 * transforme qu'à l'affichage. En cas de doute, le mot est laissé sans accent.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Le lexique : 430 000 lignes « clé<TAB>graphie », triées par clé (clé = mot sans accent,
 * en minuscules ; graphie « = » : la clé est elle-même un mot). Gardé tel quel en UNE
 * chaîne, avec la position de chaque ligne, et interrogé par dichotomie : environ 10 Mo
 * en mémoire, contre 128 Mo pour une Map de 430 000 entrées (mesuré le 05/12/2026).
 */
let lexique: { texte: string; debuts: Uint32Array } | null = null;

function charger(): { texte: string; debuts: Uint32Array } {
  if (lexique) return lexique;
  const chemin = [join(__dirname, "..", "..", "data", "mots-fr.tsv.gz"),
    join(process.cwd(), "apps", "api", "data", "mots-fr.tsv.gz"),
    join(process.cwd(), "data", "mots-fr.tsv.gz")].find((p) => existsSync(p));
  const texte = chemin ? gunzipSync(readFileSync(chemin)).toString("utf8") : "";
  const pos: number[] = [];
  for (let i = 0; i < texte.length; i = texte.indexOf("\n", i) + 1 || texte.length) {
    if (texte.charCodeAt(i) !== 10) pos.push(i);
  }
  lexique = { texte, debuts: Uint32Array.from(pos) };
  return lexique;
}

/** Valeur du lexique pour une clé, ou undefined (recherche par dichotomie). */
function chercher(cle: string): string | undefined {
  const { texte, debuts } = charger();
  let bas = 0, haut = debuts.length - 1;
  while (bas <= haut) {
    const m = (bas + haut) >> 1;
    const d = debuts[m];
    const tab = texte.indexOf("\t", d);
    const k = texte.slice(d, tab);
    if (k === cle) {
      const fin = texte.indexOf("\n", tab);
      return texte.slice(tab + 1, fin < 0 ? undefined : fin);
    }
    if (k < cle) bas = m + 1; else haut = m - 1;
  }
  return undefined;
}

function sansAccent(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** Graphie d'un mot (en minuscules, sauf nom propre ou sigle du dictionnaire), ou null s'il est inconnu. */
function graphie(mot: string): string | null {
  const k = sansAccent(mot.toLowerCase()).replace(/œ/g, "oe").replace(/æ/g, "ae");
  const v = chercher(k);
  if (v === undefined) return null;
  return v === "=" ? k : v;
}

// Élisions collées par le RNA : « lassociation », « dun », « quil », « sengager ».
const ELISIONS = ["jusqu", "lorsqu", "puisqu", "qu", "l", "d", "j", "m", "n", "s", "t", "c"];

interface Mot { texte: string; connu: boolean; propre: boolean }

/** Un mot du RNA (sans apostrophe) -> sa graphie, apostrophe rétablie au besoin. */
function corriger(brut: string, description: boolean): Mot {
  const bas = brut.toLowerCase();
  // L'« œ » a disparu du RNA : « uvre », « luvre », « manuvre ».
  const oe = /^(l|d)?(man)?uvres?$/.exec(bas);
  if (oe) return { texte: `${oe[1] ? `${oe[1]}'` : ""}${oe[2] ?? ""}œ${bas.slice((oe[1]?.length ?? 0) + (oe[2]?.length ?? 0) + 1)}`, connu: true, propre: false };
  if (bas === "etou") return { texte: "et/ou", connu: true, propre: false };
  // Formes qui existent mais presque toujours élidées dans une description (« dune MAM »).
  if (description && (bas === "dune" || bas === "laide")) return { texte: bas === "dune" ? "d'une" : "l'aide", connu: true, propre: false };
  const g = graphie(bas);
  if (g) return { texte: g, connu: true, propre: g !== g.toLowerCase() };
  for (const p of ELISIONS) {
    if (bas.length < p.length + 2 || !bas.startsWith(p)) continue;
    const reste = bas.slice(p.length);
    if (!/^[aeiouyh]/.test(sansAccent(reste))) continue;
    // « s », « c », « n » + mot : seulement devant un verbe ou « il(s) » (s'informer, c'est, n'a).
    if ((p === "s" || p === "c" || p === "n") && !/^(ils?$|est$|etai|ont$|a$|.{3,}(er|ir|re|ant|ait|aient|e|ent)$)/.test(reste)) continue;
    const r = graphie(reste);
    if (r) return { texte: `${p}'${r}`, connu: true, propre: false };
  }
  return { texte: bas, connu: false, propre: false };
}

// « a » devant ces mots est la préposition « à » (« a la », « a travers », « a destination »).
const APRES_A = /^(la|l'|le|les|des|un|une|se|s'|tout|toute|tous|toutes|travers|destination|domicile|partir|caractère|but|vocation|savoir|titre|ce|cet|cette|ces|leur|leurs|son|sa|ses|nos|notre|votre|vos|chacun|chaque|proximité|l'|d'|vie|long|terme|court|moyen|distance|temps|disposition)$/;
const AVANT_A = /^(qui|il|elle|on|association|elle|ce|cela|chacun)$/;

function prepositionA(mots: Mot[], i: number): boolean {
  const suiv = mots.slice(i + 1).find((m) => /[a-zà-ÿ]/i.test(m.texte));
  const prec = [...mots.slice(0, i)].reverse().find((m) => /[a-zà-ÿ]/i.test(m.texte));
  if (prec && AVANT_A.test(prec.texte.toLowerCase())) return false;
  if (!suiv) return false;
  const s = suiv.texte.toLowerCase();
  // « a » + infinitif (« aide a developper ») ou + mot de la liste.
  return APRES_A.test(s) || /^(l|d)'/.test(s) || (/(er|ir|re)$/.test(s) && suiv.connu && s.length > 3);
}

/** Découpe en mots (lettres) et séparateurs, corrige chaque mot. */
function analyser(texte: string, description: boolean): { mots: Mot[]; estMot: boolean[] } {
  const morceaux = texte.match(/[A-Za-zÀ-ÖØ-öø-ÿŒœ]+|[^A-Za-zÀ-ÖØ-öø-ÿŒœ]+/g) ?? [];
  const estMot = morceaux.map((m) => /^[A-Za-zÀ-ÖØ-öø-ÿŒœ]/.test(m));
  const mots = morceaux.map((m, i) => (estMot[i] ? corriger(m, description) : { texte: m, connu: true, propre: false }));
  for (let i = 0; i < mots.length; i++) {
    if (!estMot[i]) continue;
    // Dans un nom, « A » seul est toujours la préposition (« VIVRE A BEAUREGARD »).
    if (mots[i].texte === "a" && (!description || prepositionA(mots, i))) mots[i] = { ...mots[i], texte: "à" };
    // Ordinal collé à un nombre : « 3EME AGE », « 2EME » -> « 3e », « 2e ».
    if (i > 0 && /\d$/.test(mots[i - 1].texte) && /^(eme|ème|e|er|ere|ère)$/.test(mots[i].texte)) {
      mots[i] = { texte: mots[i].texte.startsWith("er") ? "er" : mots[i].texte === "ere" || mots[i].texte === "ère" ? "re" : "e", connu: true, propre: true };
    }
  }
  return { mots, estMot };
}

/** Majuscule d'un mot de nom : « d'éveil » -> « d'Éveil » ; en tête, « L'Association ». */
function majuscule(s: string, tete = false): string {
  const m = /^([a-z]+')(.*)$/.exec(s);
  if (m) return (tete ? premiere(m[1]) : m[1]) + premiere(m[2]);
  return premiere(s);
}
/** Majuscule à la première lettre seulement (début de phrase : « L'organisation »). */
function premiere(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Petits mots laissés en minuscules dans un nom (sauf en tête).
const PETITS = new Set(["de", "du", "des", "la", "le", "les", "et", "en", "pour", "à", "au", "aux", "sur", "sous", "par", "avec", "un", "une", "ou", "dans", "entre", "contre", "chez", "sans", "vers"]);

/** Ressemble à un sigle (AS, ADMR, ASPTT, FFSA, 4L) plutôt qu'à un mot ? */
function sigle(brut: string, m: Mot): boolean {
  if (m.connu) return false;
  const b = brut.toLowerCase();
  return b.length <= 4 || !/[aeiouy]/.test(b) || (b.length <= 6 && /[bcdfghjklmnpqrstvwxz]{3}/.test(b.replace(/(ch|ph|th|sch|str|spr|scr)/g, "a")));
}

/** Nom d'association : « NID DEVEIL » -> « Nid d'Éveil ». Un nom déjà en casse mixte est gardé. */
export function nomLisible(nom: string | null | undefined): string {
  const n = (nom ?? "").replace(/\s+/g, " ").trim();
  if (!n || n !== n.toUpperCase()) return n;
  const { mots, estMot } = analyser(n, false);
  const brut = n.match(/[A-Za-zÀ-ÖØ-öø-ÿŒœ]+|[^A-Za-zÀ-ÖØ-öø-ÿŒœ]+/g) ?? [];
  let premier = true;
  return mots.map((m, i) => {
    if (!estMot[i]) return m.texte;
    const tete = premier;
    premier = false;
    if (sigle(brut[i], m)) return brut[i];
    if (m.propre) return m.texte;
    // Après un tiret ou une apostrophe du RNA (« SOCIO-EDUCATIF »), même règle.
    if (!tete && PETITS.has(m.texte)) return m.texte;
    return majuscule(m.texte, tete);
  }).join("");
}

/** Description du RNA : accents, apostrophes, majuscule en tête de phrase. */
export function texteLisible(texte: string | null | undefined): string {
  const t = (texte ?? "").replace(/[ \t]+/g, " ").trim();
  if (!t) return t;
  const lettres = t.replace(/[^A-Za-z]/g, "");
  const toutMaj = lettres.length > 0 && lettres.replace(/[^A-Z]/g, "").length / lettres.length > 0.6;
  const { mots, estMot } = analyser(t, true);
  const brut = t.match(/[A-Za-zÀ-ÖØ-öø-ÿŒœ]+|[^A-Za-zÀ-ÖØ-öø-ÿŒœ]+/g) ?? [];
  let debutPhrase = true;
  return mots.map((m, i) => {
    if (!estMot[i]) {
      if (/[.!?]\s*$/.test(m.texte)) debutPhrase = true;
      return m.texte;
    }
    const b = brut[i];
    // Texte en casse mixte : un mot écrit en capitales est un sigle ou un nom (FFSA, ESSONNE).
    let s = !toutMaj && b.length > 1 && b === b.toUpperCase() && !m.connu ? b : m.texte;
    if (!toutMaj && b.charAt(0) === b.charAt(0).toUpperCase() && b.slice(1) === b.slice(1).toLowerCase()) s = premiere(s);
    if (debutPhrase) { s = premiere(s); debutPhrase = false; }
    return s;
  }).join("");
}
