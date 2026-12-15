/**
 * Service SEO : génère de VRAIES pages HTML (côté serveur) par commune, ex.
 *   /vendee/challans, /haute-garonne/toulouse, /lot/cahors …
 * avec la liste des associations en clair -> indexable par Google (la SPA, en JS,
 * ne se référence pas bien sur "association Challans").
 *
 * Couvre TOUTE la France (métropole + DROM) — voir territoires.ts.
 * Ces pages ne sont PAS mises en avant dans le site (on n'y arrive que via Google) ;
 * elles renvoient vers la carte interactive. Le sitemap.xml les liste toutes.
 */
import { Inject, Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { CATEGORIES } from "@carteasso/shared";
import { DB, type Db } from "../db/db.module";
import { SEO_DEPARTEMENTS, SEO_DEPT_CODES, SEO_CODE_BY_SLUG } from "./territoires";
import { getEnv } from "../config/env";
import { renderOg } from "./og-image";
import { confidentialiteBody, mentionsBody, type Editeur } from "./legal";
import { cleCommune, communeOfficielle, distanceKm } from "./communes-officielles";
import { nomLisible, texteLisible } from "./texte-rna";

// Domaine public, réglable par SITE_URL (voir config/env.ts) : rien d'autre à changer
// pour changer de domaine (bascule gemenskarte.fr -> carteasso.fr faite le 20/11/2026).
export const BASE = getEnv().SITE_URL.replace(/\/+$/, "");
export const HOST = new URL(BASE).host;
const MAX_LISTE = 600; // plafond d'assos affichées par page (évite des pages énormes)

const CAT_LABEL: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label]));

// Tournure naturelle pour les sous-titres H2 « Associations <…> à <ville> »
// (capte la longue traîne : "association sportive Brest", "association culturelle …").
const CAT_GENRE: Record<string, string> = {
  sport: "sportives",
  cult: "culturelles",
  eco: "écologie et environnement",
  social: "de vie locale",
  soli: "de solidarité",
  edu: "éducation et jeunesse",
  patri: "de patrimoine",
};
// Ordre d'affichage stable des catégories (celui de CATEGORIES).
const CAT_ORDER: string[] = CATEGORIES.map((c) => c.id);

// Slugs d'URL des pages catégorie×département : /<dept>/associations-sportives, etc.
// Volontairement explicites (riches en mots-clés + AUCUNE collision possible avec un
// slug de commune) -> le routeur teste d'abord ces slugs, sinon c'est une commune.
const CAT_SLUG: Record<string, string> = {
  sport: "associations-sportives",
  cult: "associations-culturelles",
  eco: "associations-environnement",
  social: "associations-vie-locale",
  soli: "associations-solidarite",
  edu: "associations-education",
  patri: "associations-patrimoine",
};
const CAT_BY_SLUG: Record<string, string> = Object.fromEntries(
  Object.entries(CAT_SLUG).map(([id, slug]) => [slug, id]),
);

// Pages « thème × commune » (/vendee/challans/associations-sportives), depuis le 05/12/2026 :
// les internautes cherchent « association sportive Challans », « association culturelle
// Bordeaux », « association sociale et solidaire Colomiers ». Une page seulement à partir de
// SEUIL_THEME associations du thème dans la commune (environ 22 000 pages) : en dessous, la
// page commune suffit, et une page maigre gaspillerait l'exploration de Google.
export const SEUIL_THEME = 15;
// « associations sportives », pour les titres et les phrases.
const THEME_PHRASE: Record<string, string> = {
  sport: "associations sportives",
  cult: "associations culturelles",
  eco: "associations pour l'environnement",
  social: "associations de vie locale",
  soli: "associations de solidarité",
  edu: "associations d'éducation et de jeunesse",
  patri: "associations de patrimoine",
};
const THEME_SINGULIER: Record<string, string> = {
  sport: "association sportive",
  cult: "association culturelle",
  eco: "association pour l'environnement",
  social: "association de vie locale",
  soli: "association de solidarité",
  edu: "association d'éducation et de jeunesse",
  patri: "association de patrimoine",
};

export function esc(s: string | null | undefined): string {
  return (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function cleanCity(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}
function slugify(s: string): string {
  return cleanCity(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
// « à » et « de » devant un nom de commune, avec les contractions du français :
// « au Mans », « aux Herbiers », « du Mans », « des Sables-d'Olonne », « d'Angers ».
function maj(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1); }
export function aCommune(nom: string): string {
  if (/^Les /.test(nom)) return `aux ${nom.slice(4)}`;
  if (/^Le /.test(nom)) return `au ${nom.slice(3)}`;
  return `à ${nom}`;
}
export function deCommune(nom: string): string {
  if (/^Les /.test(nom)) return `des ${nom.slice(4)}`;
  if (/^Le /.test(nom)) return `du ${nom.slice(3)}`;
  if (/^[AEIOUYÂÉÈÊÎÏÔÛ]/i.test(nom)) return `d'${nom}`;
  return `de ${nom}`;
}
function isoDate(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v ?? ""));
  return isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
}

/**
 * Une page commune. Depuis le 03/12/2026, une page = une commune OFFICIELLE (code INSEE),
 * qui regroupe toutes les orthographes du RNA (« La    Roche-sur-Yon », « Roche-sur-Yon »,
 * « LA ROCHE-SUR-YON »…). `paires` = les couples (ville saisie, code postal) qu'elle couvre,
 * pour retrouver ses associations en base. Les rares adresses qu'aucun référentiel ne
 * reconnaît (0,4 %) gardent une page à leur nom, comme avant.
 */
interface Commune {
  dept: string; deptSlug: string; display: string; slug: string; n: number; updated: string;
  code: string | null;          // code INSEE (null = commune non reconnue)
  cp: string | null;            // code postal principal (le plus fréquent)
  lat: number | null; lon: number | null;
  paires: [string, string][];   // (city, postal_code ou "")
  cats: Record<string, number>; // nombre d'associations par thème (catégorie)
}

interface IndexCommunes {
  list: Commune[];
  parPaire: Map<string, Commune>;   // `${dept}|${city}|${cp}` -> commune
  parSlug: Map<string, Commune>;    // `${dept}|${slug}` -> commune
  alias: Map<string, Commune>;      // `${dept}|${ancien slug}` -> commune (redirection 301)
}

@Injectable()
export class SeoService implements OnModuleInit {
  constructor(@Inject(DB) private readonly db: Db) {}
  private readonly log = new Logger("SeoService");

  /** Au démarrage puis toutes les 5 h 30 : la liste des communes et la page /chiffres sont
   *  calculées d'avance. Sans cela, le premier visiteur (souvent Googlebot) attendait
   *  2 secondes après chaque redémarrage de l'API (mesuré le 05/12/2026). */
  onModuleInit(): void {
    const prechauffer = () => {
      this.indexCommunes()
        .then(() => this.construireChiffres())
        .catch((e) => this.log.warn(`Préchauffage des pages SEO : ${String(e)}`));
    };
    setTimeout(prechauffer, 15_000).unref();
    setInterval(prechauffer, 5.5 * 3600 * 1000).unref();
  }

  // La liste des communes (tous départements couverts) change peu : cache 30 min.
  private cache: { at: number; idx: IndexCommunes } | null = null;
  private calcul: Promise<IndexCommunes> | null = null;

  private async allCommunes(): Promise<Commune[]> {
    return (await this.indexCommunes()).list;
  }

  private async indexCommunes(): Promise<IndexCommunes> {
    if (this.cache && Date.now() - this.cache.at < 30 * 60 * 1000) return this.cache.idx;
    // Une seule requête à la fois : la liste coûte un parcours de toute la table.
    this.calcul ??= this.construireIndex().finally(() => { this.calcul = null; });
    const idx = await this.calcul;
    this.cache = { at: Date.now(), idx };
    return idx;
  }

  private async construireIndex(): Promise<IndexCommunes> {
    const inList = SEO_DEPT_CODES.map((c) => `'${c}'`).join(","); // codes constants -> sûr
    // Une ligne par (ville, code postal, thème) : le compte par thème sert aux pages
    // « thème × commune » (/vendee/challans/associations-sportives).
    const parTheme = await this.db.execute<{ department: string; city: string; cp: string; category_id: string; n: number; updated: unknown }>(
      sql.raw(`
        SELECT department, city, coalesce(postal_code, '') AS cp, category_id, count(*)::int AS n, max(updated_at) AS updated
        FROM associations
        WHERE department IN (${inList}) AND status = 'published'
          AND city IS NOT NULL AND length(trim(city)) > 0
        GROUP BY department, city, coalesce(postal_code, ''), category_id
      `),
    );
    // Regroupées par (ville, code postal), avec le détail par thème.
    type Ligne = { department: string; city: string; cp: string; n: number; updated: string; cats: Record<string, number> };
    const parPaireBrute = new Map<string, Ligne>();
    for (const r of parTheme.rows) {
      const k = `${r.department}|${r.city}|${r.cp}`;
      const l = parPaireBrute.get(k) ?? { department: r.department, city: r.city, cp: r.cp, n: 0, updated: "2024-01-01", cats: {} };
      l.n += r.n;
      l.cats[r.category_id] = (l.cats[r.category_id] ?? 0) + r.n;
      const d = isoDate(r.updated);
      if (d > l.updated) l.updated = d;
      parPaireBrute.set(k, l);
    }
    const rows = { rows: [...parPaireBrute.values()] };

    // 1. Regroupement : chaque (ville, code postal) va à sa commune officielle.
    type Groupe = Commune & { cpCount: Map<string, number>; cityCount: Map<string, number>; officiel: boolean };
    const groupes = new Map<string, Groupe>();
    const groupeDePaire = new Map<string, Groupe>();
    for (const r of rows.rows) {
      const meta = SEO_DEPARTEMENTS[r.department];
      if (!meta) continue;
      const off = communeOfficielle(r.department, r.city, r.cp || null);
      const brut = slugify(cleanCity(r.city));
      if (!off && !brut) continue;
      const cle = off ? `${r.department}|${off.code}` : `${r.department}|brut|${brut}`;
      let g = groupes.get(cle);
      if (!g) {
        g = {
          dept: r.department, deptSlug: meta.slug, display: off?.nom ?? "", slug: "", n: 0, updated: "2024-01-01",
          code: off?.code ?? null, cp: null, lat: off?.lat ?? null, lon: off?.lon ?? null, paires: [], cats: {},
          cpCount: new Map(), cityCount: new Map(), officiel: !!off,
        };
        groupes.set(cle, g);
      }
      g.n += r.n;
      for (const [cat, n] of Object.entries(r.cats)) g.cats[cat] = (g.cats[cat] ?? 0) + n;
      if (r.updated > g.updated) g.updated = r.updated;
      g.paires.push([r.city, r.cp]);
      if (r.cp) g.cpCount.set(r.cp, (g.cpCount.get(r.cp) ?? 0) + r.n);
      g.cityCount.set(cleanCity(r.city), (g.cityCount.get(cleanCity(r.city)) ?? 0) + r.n);
      groupeDePaire.set(`${r.department}|${r.city}|${r.cp}`, g);
    }

    // 2. Nom affiché, code postal principal, slug (unique par département).
    const plusFrequent = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const list = [...groupes.values()].sort((a, b) => b.n - a.n || a.display.localeCompare(b.display, "fr"));
    const parSlug = new Map<string, Commune>();
    for (const g of list) {
      if (!g.officiel) g.display = plusFrequent(g.cityCount) ?? "";
      g.cp = plusFrequent(g.cpCount);
      let slug = slugify(g.display);
      if (parSlug.has(`${g.dept}|${slug}`)) slug = `${slug}-${g.code ?? g.cp ?? "2"}`;
      g.slug = slug;
      parSlug.set(`${g.dept}|${slug}`, g);
    }
    const propres: Commune[] = list.map(({ cpCount, cityCount, officiel, ...c }) => c);
    const parPaire = new Map<string, Commune>();
    const versPropre = new Map<Groupe, Commune>(list.map((g, i) => [g, propres[i]]));
    for (const [k, g] of groupeDePaire) parPaire.set(k, versPropre.get(g)!);
    const parSlugPropre = new Map<string, Commune>();
    for (const c of propres) parSlugPropre.set(`${c.dept}|${c.slug}`, c);

    // 3. Anciennes adresses (une page par orthographe, avant le 03/12/2026) : on refait
    // l'ancien calcul des slugs pour rediriger chacune vers la page de sa commune.
    const anciennes = new Map<string, { dept: string; city: string; n: number; parCommune: Map<Commune, number> }>();
    for (const r of rows.rows) {
      if (!SEO_DEPARTEMENTS[r.department]) continue;
      const k = `${r.department}|${r.city}`;
      const e = anciennes.get(k) ?? { dept: r.department, city: r.city, n: 0, parCommune: new Map() };
      e.n += r.n;
      const c = parPaire.get(`${r.department}|${r.city}|${r.cp}`);
      if (c) e.parCommune.set(c, (e.parCommune.get(c) ?? 0) + r.n);
      anciennes.set(k, e);
    }
    const alias = new Map<string, Commune>();
    const vus: Record<string, Set<string>> = {};
    let rang = 0;
    for (const e of [...anciennes.values()].sort((a, b) => b.n - a.n || (a.city < b.city ? -1 : a.city > b.city ? 1 : 0))) {
      let slug = slugify(cleanCity(e.city));
      if (!slug) continue;
      const seen = (vus[e.dept] ??= new Set());
      if (seen.has(slug)) slug = `${slug}-${rang}`;
      seen.add(slug);
      rang++;
      const cible = [...e.parCommune.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (cible && !parSlugPropre.has(`${e.dept}|${slug}`)) alias.set(`${e.dept}|${slug}`, cible);
    }
    return { list: propres, parPaire, parSlug: parSlugPropre, alias };
  }

  /** Page commune d'une adresse du RNA (null si elle n'a pas de page). */
  async communeDe(dept: string | null, city: string | null, cp: string | null): Promise<{ display: string; url: string } | null> {
    if (!dept || !city) return null;
    const c = (await this.indexCommunes()).parPaire.get(`${dept}|${city}|${cp ?? ""}`);
    return c ? { display: c.display, url: `${BASE}/${c.deptSlug}/${c.slug}` } : null;
  }

  /** Thèmes de la commune qui ont leur page (au moins SEUIL_THEME associations). */
  private themesAvecPage(c: Commune): string[] {
    return CAT_ORDER.filter((id) => (c.cats[id] ?? 0) >= SEUIL_THEME && CAT_SLUG[id]);
  }

  /** Page « thème × commune » d'une association (fil d'Ariane de sa fiche), ou null. */
  async pageTheme(dept: string | null, city: string | null, cp: string | null, catId: string): Promise<{ nom: string; url: string } | null> {
    if (!dept || !city) return null;
    const c = (await this.indexCommunes()).parPaire.get(`${dept}|${city}|${cp ?? ""}`);
    if (!c || (c.cats[catId] ?? 0) < SEUIL_THEME) return null;
    return { nom: maj(THEME_PHRASE[catId]), url: `${BASE}/${c.deptSlug}/${c.slug}/${CAT_SLUG[catId]}` };
  }

  /** Commune d'une page (/<deptSlug>/<slug>). */
  private async communeParSlug(deptSlug: string, slug: string): Promise<Commune | null> {
    const dept = SEO_CODE_BY_SLUG[deptSlug];
    if (!dept) return null;
    return (await this.indexCommunes()).parSlug.get(`${dept}|${slug}`) ?? null;
  }

  /** Ancienne adresse d'une page commune -> chemin de la page actuelle (301), ou null. */
  async redirectionCommune(deptSlug: string, slug: string): Promise<string | null> {
    const dept = SEO_CODE_BY_SLUG[deptSlug];
    if (!dept) return null;
    const c = (await this.indexCommunes()).alias.get(`${dept}|${slug}`);
    return c ? `${c.deptSlug}/${c.slug}` : null;
  }

  /** Condition SQL « associations de cette commune » (toutes ses orthographes). */
  private filtreCommune(c: Commune) {
    // Sous-requête VALUES plutôt qu'une liste IN (...) : PostgreSQL en fait une table de
    // hachage. Avec une liste, Paris (500 orthographes × codes postaux) prenait 11 s.
    const paires = sql.join(c.paires.map(([v, p]) => sql`(${v}::text, ${p}::text)`), sql`, `);
    return sql`department = ${c.dept} AND status = 'published'
      AND (city, coalesce(postal_code, '')) IN (SELECT v.city, v.cp FROM (VALUES ${paires}) AS v(city, cp))`;
  }

  /** Les communes ayant une page, les plus proches de c (toutes départements confondus). */
  private async communesProches(c: Commune, n: number): Promise<Commune[]> {
    if (c.lat == null || c.lon == null) return [];
    const ici = { lat: c.lat, lon: c.lon };
    return (await this.allCommunes())
      .filter((x) => x !== c && x.lat != null && x.lon != null && Math.abs(x.lat - c.lat!) < 0.6 && Math.abs(x.lon - c.lon!) < 0.9)
      .map((x) => ({ x, d: distanceKm(ici, { lat: x.lat!, lon: x.lon! }) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, n)
      .map((e) => e.x);
  }

  /** Points de la carte d'une page commune : [lat, lon, id, nom, catégorie], 4 000 au plus.
   *  `cat` : seulement un thème (carte d'une page « thème × commune »). */
  async pointsCommune(deptSlug: string, slug: string, cat?: string): Promise<{ points: [number, number, string, string, string, number][] } | null> {
    const c = await this.communeParSlug(deptSlug, slug);
    if (!c) return null;
    const theme = cat && CAT_SLUG[cat] ? cat : null;
    // Points écartés : ceux à plus de 40 km de la commune. En 12/2026, 56 598 fiches étaient
    // posées au point (0,0) (géocodage raté), d'autres à l'adresse d'un siège lointain ;
    // sans ce filtre, la carte de Nantes dézoomait jusqu'au golfe de Guinée.
    // Un cadre de ± 0,4° (environ 45 km sur 30 km) : simple comparaison de coordonnées,
    // bien plus rapide qu'une vraie distance (Paris : 11 s avec ST_DWithin en geography).
    const cle = `${c.dept}|${c.slug}|${theme ?? ""}`;
    const enCache = this.cachePoints.get(cle);
    if (enCache && Date.now() - enCache.at < 30 * 60 * 1000) return enCache.data;
    const proche = c.lat != null && c.lon != null
      ? sql`ST_X(location) BETWEEN ${c.lon - 0.4} AND ${c.lon + 0.4} AND ST_Y(location) BETWEEN ${c.lat - 0.4} AND ${c.lat + 0.4}`
      : sql`NOT (abs(ST_X(location)) < 0.01 AND abs(ST_Y(location)) < 0.01)`;
    const r = await this.db.execute<{ id: string; name: string; category_id: string; lat: number; lng: number; approx: boolean }>(sql`
      SELECT id, name, category_id, ST_Y(location) AS lat, ST_X(location) AS lng,
             (meta->>'geoApprox') = 'true' AS approx
      FROM associations
      WHERE ${this.filtreCommune(c)} AND location IS NOT NULL AND ${proche}
        ${theme ? sql`AND category_id = ${theme}` : sql``}
      ORDER BY (coalesce(social, '{}'::jsonb) <> '{}'::jsonb) DESC, name ASC
      LIMIT 4000
    `);
    // Associations sans adresse précise : posées au hasard près du centre de la commune
    // (meta.geoApprox). On les ramène toutes au centre : la carte les regroupe en un seul
    // point qui les liste, au lieu d'un nuage de points sans signification (05/12/2026).
    const centre = c.lat != null && c.lon != null ? [Math.round(c.lat * 1e5) / 1e5, Math.round(c.lon * 1e5) / 1e5] : null;
    const data = {
      points: r.rows.map((a): [number, number, string, string, string, number] => {
        const [la, lo] = a.approx && centre ? centre : [Math.round(a.lat * 1e5) / 1e5, Math.round(a.lng * 1e5) / 1e5];
        // 6e valeur : 1 = sans adresse précise (la bulle le dit, comme sur la carte interactive).
        return [la, lo, a.id, nomLisible(a.name), a.category_id, a.approx ? 1 : 0];
      }),
    };
    // Cache borné : 300 communes au plus (les plus récentes), 30 minutes chacune.
    if (this.cachePoints.size >= 300) this.cachePoints.delete(this.cachePoints.keys().next().value!);
    this.cachePoints.set(cle, { at: Date.now(), data });
    return data;
  }
  private cachePoints = new Map<string, { at: number; data: { points: [number, number, string, string, string, number][] } }>();

  /** Identité de l'éditeur (schema.org) : répétée sur chaque page pour que Google
   *  et les moteurs IA rattachent toutes les pages à la même entité « CarteAsso »
   *  (Knowledge Graph, citations « selon CarteAsso… »). */
  private publisherLd(): object[] {
    return [
      {
        "@context": "https://schema.org", "@type": "Organization", "@id": `${BASE}/#org`,
        name: "CarteAsso", url: `${BASE}/`,
        logo: { "@type": "ImageObject", url: `${BASE}/icon-512.png`, width: 512, height: 512 },
        description: "Carte interactive et gratuite de toutes les associations de France, à partir du Répertoire National des Associations (RNA).",
        sameAs: ["https://github.com/King4Kats/CarteAsso"],
      },
      {
        "@context": "https://schema.org", "@type": "WebSite", "@id": `${BASE}/#site`,
        name: "CarteAsso", alternateName: ["Carte Asso", "La carte des associations"],
        url: `${BASE}/`, inLanguage: "fr-FR", publisher: { "@id": `${BASE}/#org` },
      },
    ];
  }

  /** Barre de partage SANS JavaScript (la CSP interdit le JS inline) : de simples liens. */
  private shareBar(url: string, text: string): string {
    const u = encodeURIComponent(url);
    const t = encodeURIComponent(text);
    const links: [string, string][] = [
      ["WhatsApp", `https://wa.me/?text=${t}%20${u}`],
      ["Facebook", `https://www.facebook.com/sharer/sharer.php?u=${u}`],
      ["X", `https://twitter.com/intent/tweet?url=${u}&text=${t}`],
      ["LinkedIn", `https://www.linkedin.com/sharing/share-offsite/?url=${u}`],
      ["E-mail", `mailto:?subject=${t}&body=${u}`],
    ];
    return `<div class="share"><span>Partager :</span>${links
      .map(([n, href]) => `<a href="${esc(href)}" target="_blank" rel="noopener nofollow">${n}</a>`)
      .join("")}</div>`;
  }

  /** Enveloppe un contenu dans un document HTML complet (head SEO + style minimal). */
  /** Gabarit HTML commun des pages SEO (public : aussi utilisé par les pages /recherche et
   *  /association/<id> du module « ouvert »). `robots` : par défaut indexable. */
  doc(o: { title: string; desc: string; canonical: string; jsonld?: string; body: string; share?: string; og?: string; robots?: string; head?: string }): string {
    const og = o.og ?? `${BASE}/og-image.png`;
    // Le JSON-LD de la page + l'identité éditeur, en un seul bloc.
    const own = o.jsonld ? JSON.parse(o.jsonld) : [];
    const ld = JSON.stringify([...(Array.isArray(own) ? own : [own]), ...this.publisherLd()]).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.desc)}">
<link rel="canonical" href="${o.canonical}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#e11567">
<meta name="robots" content="${o.robots ?? "index, follow, max-image-preview:large, max-snippet:-1"}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="CarteAsso">
<meta property="og:locale" content="fr_FR">
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.desc)}">
<meta property="og:url" content="${o.canonical}">
<meta property="og:image" content="${og}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(o.title)}">
<meta name="twitter:description" content="${esc(o.desc)}">
<meta name="twitter:image" content="${og}">
<script type="application/ld+json">${ld}</script>
<script defer src="/stats.js"></script>
${o.head ?? ""}<style>
:root{--ink:#15151b;--muted:#6b7280;--accent:#ff2d78;--bg:#fff;--soft:#fbfbf9;--line:#ececec}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg);line-height:1.6}
.wrap{max-width:880px;margin:0 auto;padding:20px 20px 64px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 0;border-bottom:1px solid var(--line);margin-bottom:28px}
.logo{font-weight:800;font-size:20px;letter-spacing:-.02em;color:var(--ink);text-decoration:none}.logo span{color:var(--accent)}
.cta{display:inline-block;background:var(--accent);color:#fff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:999px;white-space:nowrap}
h1{font-size:clamp(26px,5vw,38px);font-weight:800;letter-spacing:-.03em;line-height:1.1;margin:0 0 12px}
h2{font-size:20px;font-weight:800;letter-spacing:-.02em;margin:32px 0 12px}
h3{font-size:16px;font-weight:700;margin:20px 0 6px;color:var(--ink)}
.lead{font-size:17px;color:var(--muted);margin:0 0 28px}
.lead strong{color:var(--ink);font-weight:700}
ul.assos{list-style:none;padding:0;margin:0;display:grid;gap:8px}
ul.assos li{padding:11px 15px;border:1px solid var(--line);border-radius:12px;background:var(--soft)}
.nom{font-weight:700}.cat{color:var(--muted);font-size:13px}
ul.assos a{color:var(--accent);text-decoration:none;font-size:13px;font-weight:600;margin-left:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px}
.grid a{padding:9px 13px;border:1px solid var(--line);border-radius:10px;text-decoration:none;color:var(--ink);font-weight:600;font-size:14px;background:var(--soft)}
.grid a:hover{border-color:var(--accent)}.grid .c{color:var(--muted);font-weight:500}
.deps{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.deps a{font-size:13px;color:var(--muted);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:5px 12px}
footer{margin-top:48px;padding-top:20px;border-top:1px solid var(--line);color:var(--muted);font-size:13px}
footer a{color:var(--muted)}
.logo img{display:block;height:34px;width:auto}
.share{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 24px;font-size:13px;color:var(--muted)}
.share a{border:1px solid var(--line);border-radius:999px;padding:5px 12px;color:var(--ink);text-decoration:none;font-weight:600}
.share a:hover{border-color:var(--accent)}
.box{border:1px solid var(--line);border-radius:16px;padding:18px 20px;background:var(--soft);margin-top:32px}
.box h2{margin-top:0}
textarea.code{width:100%;font:13px/1.5 ui-monospace,Consolas,monospace;border:1px solid var(--line);border-radius:10px;padding:10px;resize:vertical;background:#fff}
table.stats{width:100%;border-collapse:collapse;font-size:15px}
table.stats th,table.stats td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line)}
table.stats td.n{text-align:right;font-variant-numeric:tabular-nums;font-weight:700}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:0 0 24px}
.kpis div{border:1px solid var(--line);border-radius:14px;padding:14px 16px;background:var(--soft)}
.kpis b{display:block;font-size:26px;letter-spacing:-.02em}.kpis span{color:var(--muted);font-size:13px}
/* Téléphone : « Voir la carte interactive → » débordait de 17 px à 375 px de large et
   faisait défiler TOUTES les pages de côté (vu le 05/12/2026). */
@media(max-width:480px){header .cta{padding:8px 14px;font-size:14px}header .cta .long{display:none}.logo img{height:30px}}
</style>
</head>
<body><div class="wrap">
<header>
  <a class="logo" href="/" aria-label="CarteAsso — accueil"><img src="/logo.svg?v=fr" alt="CarteAsso.fr" width="131" height="34"></a>
  <a class="cta" href="/">Voir la carte<span class="long"> interactive</span> →</a>
</header>
${o.share ?? ""}
${o.body}
<div style="text-align:center;margin:40px 0 0;padding-top:24px;border-top:1px solid #e5e5ea"><div style="font-size:11.5px;font-weight:800;letter-spacing:.12em;color:#8a8a99;margin-bottom:10px">SOUTENU PAR</div><a href="https://temonia.fr" rel="noopener" title="Témonia — Faire vivre le patrimoine immatériel" style="display:inline-block;vertical-align:middle;margin:0 18px"><img src="/soutiens/temonia.svg?v=1" alt="Témonia" width="150" height="57" style="height:57px;width:auto"></a><a href="https://www.fetes-de-france.fr" rel="noopener" title="FCF France — Festivals, Carnavals et Fêtes de France" style="display:inline-block;vertical-align:middle;margin:0 18px"><img src="/soutiens/fcf-france.png?v=1" alt="FCF France — Festivals, Carnavals et Fêtes de France" width="99" height="90" style="height:90px;width:auto"></a></div>
<footer>Données issues du Répertoire National des Associations (RNA) et du registre des associations d'Alsace-Moselle (AMALIA), publiés sur data.gouv.fr, et enrichissements CarteAsso, sous <a href="https://www.etalab.gouv.fr/licence-ouverte-open-licence/" rel="license">Licence Ouverte 2.0</a> (réutilisation libre avec mention « CarteAsso — ${HOST} »). · <a href="/">Accueil</a> · <a href="/territoires">Toutes les communes</a> · <a href="/chiffres">Les associations en chiffres</a> · <a href="/mairies">Vous êtes une mairie ?</a> · <a href="/badge">Vous êtes une association ?</a> · <a href="/mentions-legales">Mentions légales</a> · <a href="/confidentialite">Confidentialité</a></footer>
</div></body></html>`;
  }

  /** Fil d'Ariane schema.org (BreadcrumbList) : aide Google à afficher le chemin. */
  breadcrumb(items: [string, string][]): object {
    return {
      "@context": "https://schema.org", "@type": "BreadcrumbList",
      itemListElement: items.map(([name, url], i) => ({
        "@type": "ListItem", position: i + 1, name, item: url,
      })),
    };
  }

  /** Petite barre de liens vers les autres départements couverts (cross-linking crawl). */
  private autresDepts(currentSlug?: string): string {
    const links = Object.values(SEO_DEPARTEMENTS)
      .filter((d) => d.slug !== currentSlug)
      .map((d) => `<a href="/${d.slug}">${esc(d.nom)}</a>`)
      .join("");
    return `<div class="deps">${links}</div>`;
  }

  /** Page d'une commune : /<deptSlug>/<communeSlug>. null si introuvable. */
  async communePage(deptSlug: string, communeSlug: string): Promise<string | null> {
    const c = await this.communeParSlug(deptSlug, communeSlug);
    if (!c) return null;
    const deptCode = c.dept;
    const { nom: deptNom, region } = SEO_DEPARTEMENTS[deptCode];
    // Au-delà de 600 associations (grandes villes), on garde d'abord celles qui ont un
    // lien vérifié : la page montre les fiches les plus utiles, pas les 600 premiers noms.
    const rows = await this.db.execute<{ id: string; name: string; category_id: string; social: Record<string, string> | null; website: string | null }>(sql`
      SELECT id, name, category_id, social, website
      FROM associations
      WHERE ${this.filtreCommune(c)}
      ORDER BY (coalesce(social, '{}'::jsonb) <> '{}'::jsonb) DESC, name ASC
      LIMIT ${MAX_LISTE}
    `);
    const items = rows.rows;

    // Une ligne <li> d'association (nom + catégorie + éventuel lien site officiel).
    // Le lien n'est rendu que s'il commence par http(s) : esc() neutralise les
    // guillemets mais pas un schéma dangereux du type javascript: (défense en
    // profondeur — la validation d'URL en amont accepte n'importe quel schéma).
    const renderLi = (a: typeof items[number]): string => {
      const label = CAT_LABEL[a.category_id] ?? "Association";
      const site = a.social?.website || a.website || null;
      const safeSite = site && /^https?:\/\//i.test(site) ? site : null;
      const link = safeSite ? ` <a href="${esc(safeSite)}" target="_blank" rel="nofollow noopener">site</a>` : "";
      // Le nom mène à la fiche de l'association (/association/<id>) : page à citer.
      return `  <li><a class="nom" href="/association/${a.id}" style="color:inherit;font-size:inherit;margin:0">${esc(nomLisible(a.name))}</a> <span class="cat">· ${esc(label)}</span>${link}</li>`;
    };

    // On REGROUPE par catégorie : chaque groupe devient une section avec un H2
    // riche en mots-clés ("Associations sportives à <ville>"). Bien meilleur pour
    // le référencement que la liste à plat (structure + longue traîne).
    const fr = (n: number) => n.toLocaleString("fr-FR");
    const byCat: Record<string, typeof items> = {};
    for (const a of items) (byCat[a.category_id] ??= []).push(a);
    const catsPresent = CAT_ORDER.filter((id) => byCat[id]?.length);
    const sections = catsPresent.map((id) => {
      const genre = CAT_GENRE[id] ?? (CAT_LABEL[id] ?? "").toLowerCase();
      const lis = byCat[id].map(renderLi).join("\n");
      // Lien vers la page du thème dans la commune, quand elle existe (toutes les assos
      // du thème, avec leur objet) : maillage vers les pages « thème × commune ».
      const tout = (c.cats[id] ?? 0) >= SEUIL_THEME
        ? `\n<p class="lead" style="font-size:14px;margin:10px 0 0"><a href="/${c.deptSlug}/${c.slug}/${CAT_SLUG[id]}">Toutes les ${fr(c.cats[id])} ${esc(THEME_PHRASE[id])} ${esc(deCommune(c.display))} →</a></p>` : "";
      return `<h2>Associations ${esc(genre)} ${esc(aCommune(c.display))}</h2>\n<ul class="assos">\n${lis}\n</ul>${tout}`;
    }).join("\n");
    const reste = c.n > items.length ? `<p class="lead">… et ${c.n - items.length} autres associations ${esc(aCommune(c.display))}, à découvrir sur la <a href="/">carte interactive</a>.</p>` : "";

    // Maillage interne : les communes LES PLUS PROCHES (par distance, départements
    // voisins compris), sinon les plus grandes du département. Un lien vers une commune
    // voisine aide le visiteur… et le robot, qui découvre ainsi les petites communes.
    const proches = await this.communesProches(c, 18);
    const voisinesListe = proches.length ? proches : (await this.allCommunes())
      .filter((x) => x.dept === deptCode && x !== c).slice(0, 18);
    const voisines = voisinesListe
      .map((x) => `<a href="/${x.deptSlug}/${x.slug}">Associations ${esc(aCommune(x.display))}</a>`)
      .join("");
    const voisinesTitre = proches.length ? `Associations près ${esc(deCommune(c.display))}` : `Autres communes — ${esc(deptNom)}`;
    const lieuCourt = c.cp ?? deptNom; // « Challans (85300) » : le code postal départage les homonymes

    // Phrase d'intro unique : ville + département + région + nombre + catégories.
    const themes = catsPresent.map((id) => (CAT_LABEL[id] ?? "").toLowerCase()).filter(Boolean);
    const themesTxt = themes.length ? themes.join(", ") : "sport, culture, solidarité, environnement, éducation";

    // FAQ : réponses courtes et autonomes (titres en questions). Restituées en
    // HTML visible ET en schema FAQPage -> citables par les moteurs IA (AI Overviews,
    // ChatGPT, Perplexity) qui répondent aux requêtes "associations à <ville>".
    // Nombre de fiches avec un lien vérifié (site, réseau social, HelloAsso) : contenu
    // propre à la commune, et réponse à « où trouver le site d'une asso de <ville> ».
    const nLiens = (await this.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM associations
      WHERE ${this.filtreCommune(c)} AND coalesce(social, '{}'::jsonb) <> '{}'::jsonb`)).rows[0]?.n ?? 0;
    const assos = (n: number) => `${fr(n)} association${n > 1 ? "s" : ""}`;
    const prochesTxt = proches.slice(0, 5).map((x) => x.display).join(", ");

    const faq: [string, string][] = [
      [
        `Combien d'associations y a-t-il ${aCommune(c.display)} ?`,
        `${c.display} (${lieuCourt}, ${deptNom}) compte ${assos(c.n)} référencée${c.n > 1 ? "s" : ""} sur CarteAsso, issues du Répertoire National des Associations (RNA)${nLiens ? `, dont ${fr(nLiens)} avec un site internet ou un réseau social vérifié` : ""}.`,
      ],
      [
        `Où voir la carte des associations ${deCommune(c.display)} ?`,
        `Sur cette page : la carte place les associations ${deCommune(c.display)} à leur adresse, en couleur selon leur domaine ; un clic sur un point ouvre la fiche. Pour explorer aussi les communes voisines, ouvrez la carte interactive de CarteAsso (${HOST}), gratuite et sans inscription.`,
      ],
      [
        `Comment trouver une association ${aCommune(c.display)} ?`,
        `Parcourez la liste par thème (${themesTxt}), ou cherchez une activité précise avec le moteur de recherche de CarteAsso. Chaque fiche donne les coordonnées de l'association, son site et ses réseaux sociaux quand ils ont été vérifiés.`,
      ],
      [
        `Existe-t-il un annuaire des associations ${deCommune(c.display)} ?`,
        `Oui : cette page est un annuaire gratuit et à jour des associations ${deCommune(c.display)}, classées par domaine, avec leur adresse sur la carte, leur site et leurs réseaux sociaux quand ils ont été vérifiés. Il est tiré du Répertoire National des Associations (RNA).`,
      ],
      [
        `Quels types d'associations trouve-t-on ${aCommune(c.display)} ?`,
        themes.length
          ? `${maj(aCommune(c.display))}, on trouve notamment des associations ${themes.join(", ")}.`
          : `On trouve ${aCommune(c.display)} des associations dans des domaines variés : sport, culture, solidarité, environnement, éducation.`,
      ],
      ...(prochesTxt ? [[
        `Quelles communes proches ${deCommune(c.display)} ont aussi des associations ?`,
        `Autour ${deCommune(c.display)}, CarteAsso recense aussi les associations de ${prochesTxt}. Leurs pages sont liées en bas de celle-ci.`,
      ] as [string, string]] : []),
    ];
    const faqHtml = `<h2>Questions fréquentes sur les associations ${esc(aCommune(c.display))}</h2>\n` +
      faq.map(([q, a]) => `<h3>${esc(q)}</h3>\n<p class="lead">${esc(a)}</p>`).join("\n");

    // Titre : la requête visée d'abord (« associations <commune> »), puis « carte » (les
    // recherches « carte associations <commune> »), le code postal et le nombre.
    const title = c.n > 1
      ? `Associations ${aCommune(c.display)} (${lieuCourt}) : carte et liste des ${fr(c.n)} assos`
      : `Association ${aCommune(c.display)} (${lieuCourt}) : carte et coordonnées`;
    const desc = `Carte, liste et annuaire des ${assos(c.n)} ${deCommune(c.display)} (${c.cp ? `${c.cp}, ` : ""}${deptNom}) : ${themesTxt}. Coordonnées, site et réseaux vérifiés, gratuitement.`;
    const url = `${BASE}/${c.deptSlug}/${c.slug}`;
    const jsonld = JSON.stringify([
      {
        "@context": "https://schema.org", "@type": "ItemList",
        name: `Associations ${aCommune(c.display)} (${deptNom})`, numberOfItems: c.n,
        itemListElement: items.slice(0, 100).map((a, i) => ({
          "@type": "ListItem", position: i + 1, name: nomLisible(a.name), url: `${BASE}/association/${a.id}`,
        })),
      },
      ...(c.lat != null && c.lon != null ? [{
        "@context": "https://schema.org", "@type": "Place", "@id": `${url}#commune`,
        name: c.display,
        address: { "@type": "PostalAddress", addressLocality: c.display, ...(c.cp ? { postalCode: c.cp } : {}), addressRegion: region, addressCountry: "FR" },
        geo: { "@type": "GeoCoordinates", latitude: c.lat, longitude: c.lon },
        hasMap: url,
        ...(c.code ? { identifier: { "@type": "PropertyValue", propertyID: "INSEE", value: c.code } } : {}),
      }] : []),
      this.breadcrumb([
        ["Accueil", `${BASE}/`],
        [deptNom, `${BASE}/${c.deptSlug}`],
        [c.display, url],
      ]),
      {
        "@context": "https://schema.org", "@type": "FAQPage",
        mainEntity: faq.map(([q, a]) => ({
          "@type": "Question", name: q,
          acceptedAnswer: { "@type": "Answer", text: a },
        })),
      },
    ]);
    // Carte : un bloc vide que /carte-commune.js remplit quand il devient visible (Leaflet
    // et les points ne sont chargés qu'à ce moment : la page reste légère pour Google).
    const carte = `<h2>Carte des associations ${esc(deCommune(c.display))}</h2>
<div id="carte-commune" class="carte" data-ville="${esc(c.display)}" data-points="/api/seo/points/${c.deptSlug}/${c.slug}"${c.lat != null && c.lon != null ? ` data-lat="${c.lat}" data-lon="${c.lon}"` : ""} role="region" aria-label="Carte des associations ${esc(deCommune(c.display))}"><p class="lead">La carte des associations ${esc(deCommune(c.display))} s'affiche ici. Sans JavaScript, ouvrez la <a href="/">carte interactive</a>.</p></div>
<p class="lead" style="font-size:13px;margin-top:6px">Un point = une association, à l'adresse déclarée au RNA. Couleur = domaine. <a href="/">Ouvrir la carte interactive de CarteAsso →</a></p>`;
    // Pages thème × commune existantes, en tête de page : « Associations sportives (52) ».
    const themesPages = this.themesAvecPage(c).map((id) =>
      `<a href="/${c.deptSlug}/${c.slug}/${CAT_SLUG[id]}">${esc(maj(THEME_PHRASE[id]))} <span class="c">${fr(c.cats[id])}</span></a>`).join("");
    const ariane = `<nav class="ariane" aria-label="Fil d'Ariane" style="font-size:13px;color:var(--muted);margin:0 0 10px"><a href="/" style="color:var(--muted)">Accueil</a> › <a href="/${c.deptSlug}" style="color:var(--muted)">${esc(deptNom)}</a> › <span aria-current="page">${esc(c.display)}</span></nav>`;
    const body = `
${ariane}
<h1>Associations ${esc(aCommune(c.display))} : carte, liste et annuaire</h1>
<p class="lead">Vous cherchez une <strong>association ${esc(aCommune(c.display))}</strong> ? L'annuaire CarteAsso référence ${assos(c.n)} ${esc(aCommune(c.display))}${c.cp ? ` (${esc(c.cp)})` : ""}, dans le département ${esc(deptNom)} (${esc(region)}) — ${esc(themesTxt)}${nLiens ? `. ${fr(nLiens)} d'entre elles ont un site ou un réseau social vérifié` : ""}. Retrouvez-les sur la carte et dans la liste ci-dessous. Voir aussi <a href="/${c.deptSlug}">toutes les communes — ${esc(deptNom)}</a>.</p>
${themesPages ? `<div class="deps" style="margin:0 0 8px">${themesPages}</div>` : ""}
${carte}
<h2>Liste des associations ${esc(deCommune(c.display))} par domaine</h2>
${sections}
${reste}
${faqHtml}
${this.integrerBox(c.deptSlug, c.slug, c.display)}
${voisines ? `<h2>${voisinesTitre}</h2>\n<div class="deps">${voisines}</div>` : ""}`;
    const share = this.shareBar(url, `Les ${c.n} associations ${deCommune(c.display)}, sur une carte :`);
    const head = `<style>.carte{height:420px;border:1px solid var(--line);border-radius:12px;background:var(--soft);overflow:hidden}.carte p{padding:16px}@media(max-width:600px){.carte{height:320px}}</style>
<script defer src="/carte-commune.js?v=3"></script>
`;
    return this.doc({ title, desc, canonical: url, jsonld, body, share, head, og: `${BASE}/og/${c.deptSlug}/${c.slug}.png` });
  }

  /** Page « thème × commune » : /<deptSlug>/<commune>/associations-sportives. null si la
   *  commune ou le thème est inconnu, ou si la commune a moins de SEUIL_THEME associations
   *  de ce thème (pas de page maigre). */
  async communeThemePage(deptSlug: string, communeSlug: string, themeSlug: string): Promise<string | null> {
    const c = await this.communeParSlug(deptSlug, communeSlug);
    const catId = CAT_BY_SLUG[themeSlug];
    if (!c || !catId || (c.cats[catId] ?? 0) < SEUIL_THEME) return null;
    const { nom: deptNom, region } = SEO_DEPARTEMENTS[c.dept];
    const n = c.cats[catId];
    const phrase = THEME_PHRASE[catId];
    const fr = (x: number) => x.toLocaleString("fr-FR");
    const lieuCourt = c.cp ?? deptNom;
    const urlCommune = `${BASE}/${c.deptSlug}/${c.slug}`;
    const url = `${urlCommune}/${themeSlug}`;

    const rows = await this.db.execute<{ id: string; name: string; description: string | null; social: Record<string, string> | null; website: string | null }>(sql`
      SELECT id, name, description, social, website
      FROM associations
      WHERE ${this.filtreCommune(c)} AND category_id = ${catId}
      ORDER BY (coalesce(social, '{}'::jsonb) <> '{}'::jsonb) DESC, name ASC
      LIMIT ${MAX_LISTE}
    `);
    const items = rows.rows.map((a) => ({ ...a, nom: nomLisible(a.name) }));
    const nLiens = items.filter((a) => a.social && Object.keys(a.social).length).length;
    // Chaque association avec le début de son objet : du contenu propre à la page,
    // que la page commune (noms seuls) n'a pas.
    const lis = items.map((a) => {
      const site = a.social?.website || a.website || null;
      const safe = site && /^https?:\/\//i.test(site) ? site : null;
      const objet = a.description ? texteLisible(a.description) : "";
      const court = objet.length > 160 ? `${objet.slice(0, 160).replace(/\s+\S*$/, "")}…` : objet;
      return `  <li><a class="nom" href="/association/${a.id}" style="color:inherit;font-size:inherit;margin:0">${esc(a.nom)}</a>${safe ? ` <a href="${esc(safe)}" target="_blank" rel="nofollow noopener">site</a>` : ""}${court ? `<br><span class="cat">${esc(court)}</span>` : ""}</li>`;
    }).join("\n");
    const reste = n > items.length ? `<p class="lead">… et ${fr(n - items.length)} autres ${esc(phrase)} ${esc(aCommune(c.display))}, sur la <a href="/">carte interactive</a>.</p>` : "";

    // Maillage : les autres thèmes de la commune, le même thème dans les communes proches.
    const autresThemes = CAT_ORDER.filter((id) => id !== catId && (c.cats[id] ?? 0) > 0).map((id) => {
      const lien = (c.cats[id] ?? 0) >= SEUIL_THEME ? `/${c.deptSlug}/${c.slug}/${CAT_SLUG[id]}` : `/${c.deptSlug}/${c.slug}`;
      return `<a href="${lien}">${esc(maj(THEME_PHRASE[id] ?? ""))} ${esc(aCommune(c.display))} <span class="c">${c.cats[id]}</span></a>`;
    }).join("");
    const proches = (await this.communesProches(c, 40)).filter((x) => (x.cats[catId] ?? 0) >= SEUIL_THEME).slice(0, 12);
    const prochesLiens = proches.map((x) =>
      `<a href="/${x.deptSlug}/${x.slug}/${themeSlug}">${esc(maj(phrase))} ${esc(aCommune(x.display))} <span class="c">${x.cats[catId]}</span></a>`).join("");

    const exemples = items.slice(0, 3).map((a) => a.nom).join(", ");
    const faq: [string, string][] = [
      [`Combien y a-t-il d'${phrase} ${aCommune(c.display)} ?`,
        `${c.display} (${lieuCourt}, ${deptNom}) compte ${fr(n)} ${phrase} référencées sur CarteAsso, d'après le Répertoire National des Associations${nLiens ? `, dont ${fr(nLiens)} avec un site ou un réseau social vérifié` : ""}.`],
      [`Comment trouver une ${THEME_SINGULIER[catId]} ${aCommune(c.display)} ?`,
        `La liste ci-dessous les donne toutes, avec le début de leur objet et leur site quand il a été vérifié ; la carte les place à leur adresse. Par exemple : ${exemples}.`],
      [`Quelles autres associations ${aCommune(c.display)} ?`,
        `${maj(aCommune(c.display))}, CarteAsso recense ${fr(c.n)} associations en tout, dans tous les domaines : la page « Associations ${aCommune(c.display)} » les présente toutes, par thème.`],
    ];
    const faqHtml = `<h2>Questions fréquentes</h2>\n` + faq.map(([q, r]) => `<h3>${esc(q)}</h3>\n<p class="lead">${esc(r)}</p>`).join("\n");

    const ariane: [string, string][] = [["Accueil", `${BASE}/`], [deptNom, `${BASE}/${c.deptSlug}`], [c.display, urlCommune], [maj(phrase), url]];
    const arianeHtml = `<nav class="ariane" aria-label="Fil d'Ariane" style="font-size:13px;color:var(--muted);margin:0 0 10px">${ariane
      .map(([nom, u], i) => (i < ariane.length - 1 ? `<a href="${esc(u.replace(BASE, "") || "/")}" style="color:var(--muted)">${esc(nom)}</a>` : `<span aria-current="page">${esc(nom)}</span>`))
      .join(" › ")}</nav>`;
    const titre = `${maj(phrase)} ${aCommune(c.display)} (${lieuCourt}) : liste et carte des ${fr(n)} assos`;
    const desc = `Liste, carte et annuaire des ${fr(n)} ${phrase} ${deCommune(c.display)} (${c.cp ? `${c.cp}, ` : ""}${deptNom}) : ${exemples}… Coordonnées, sites et réseaux vérifiés.`;
    const jsonld = JSON.stringify([
      {
        "@context": "https://schema.org", "@type": "ItemList",
        name: `${maj(phrase)} ${aCommune(c.display)}`, numberOfItems: n,
        itemListElement: items.slice(0, 100).map((a, i) => ({ "@type": "ListItem", position: i + 1, name: a.nom, url: `${BASE}/association/${a.id}` })),
      },
      this.breadcrumb(ariane),
      { "@context": "https://schema.org", "@type": "FAQPage",
        mainEntity: faq.map(([q, r]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: r } })) },
    ]);
    const carte = `<h2>Carte des ${esc(phrase)} ${esc(deCommune(c.display))}</h2>
<div id="carte-commune" class="carte" data-ville="${esc(c.display)}" data-points="/api/seo/points/${c.deptSlug}/${c.slug}?cat=${catId}"${c.lat != null && c.lon != null ? ` data-lat="${c.lat}" data-lon="${c.lon}"` : ""} role="region" aria-label="Carte des ${esc(phrase)} ${esc(deCommune(c.display))}"><p class="lead">La carte s'affiche ici. Sans JavaScript, ouvrez la <a href="/">carte interactive</a>.</p></div>`;
    const body = `
${arianeHtml}
<h1>${esc(maj(phrase))} ${esc(aCommune(c.display))}</h1>
<p class="lead">CarteAsso référence <strong>${fr(n)} ${esc(phrase)} ${esc(aCommune(c.display))}</strong>${c.cp ? ` (${esc(c.cp)})` : ""}, dans le département ${esc(deptNom)} (${esc(region)})${nLiens ? `, dont ${fr(nLiens)} avec un site ou un réseau social vérifié` : ""}. Voici leur liste et leur carte. Voir aussi <a href="/${c.deptSlug}/${c.slug}">toutes les associations ${esc(aCommune(c.display))}</a> et les <a href="/${c.deptSlug}/${themeSlug}">${esc(phrase)} du département ${esc(deptNom)}</a>.</p>
${carte}
<h2>Liste des ${esc(phrase)} ${esc(deCommune(c.display))}</h2>
<ul class="assos">
${lis}
</ul>
${reste}
${faqHtml}
${autresThemes ? `<h2>Autres associations ${esc(aCommune(c.display))}</h2>\n<div class="deps">${autresThemes}</div>` : ""}
${prochesLiens ? `<h2>${esc(maj(phrase))} près ${esc(deCommune(c.display))}</h2>\n<div class="deps">${prochesLiens}</div>` : ""}`;
    const head = `<style>.carte{height:380px;border:1px solid var(--line);border-radius:12px;background:var(--soft);overflow:hidden}.carte p{padding:16px}@media(max-width:600px){.carte{height:300px}}</style>
<script defer src="/carte-commune.js?v=3"></script>
`;
    return this.doc({ title: titre, desc, canonical: url, jsonld, body, head, og: `${BASE}/og/${c.deptSlug}/${c.slug}.png`,
      share: this.shareBar(url, `Les ${n} ${phrase} ${deCommune(c.display)}, sur une carte :`) });
  }

  /** Ancienne adresse d'une page thème × commune -> chemin actuel (301), ou null. */
  async redirectionTheme(deptSlug: string, slug: string, themeSlug: string): Promise<string | null> {
    if (!CAT_BY_SLUG[themeSlug]) return null;
    const nouvelle = await this.redirectionCommune(deptSlug, slug);
    return nouvelle ? `${nouvelle}/${themeSlug}` : null;
  }

  /** Encart viral d'une page commune : la mairie intègre la liste sur son site
   *  (iframe -> lien retour), l'asso pose le badge. Sans JS : le code est dans un
   *  textarea en lecture seule, à sélectionner. */
  private integrerBox(deptSlug: string, slug: string, display: string): string {
    const iframe = `<iframe src="${BASE}/embed/${deptSlug}/${slug}" title="Associations ${esc(deCommune(display))} — CarteAsso" width="100%" height="760" style="border:0;border-radius:12px" loading="lazy"></iframe>`;
    return `<div class="box">
<h2>Mairie, office de tourisme : affichez les associations ${esc(deCommune(display))}</h2>
<p class="lead" style="margin-bottom:12px">Copiez ce code dans une page de votre site : la carte de la commune avec toutes ses associations, puis leur liste. Tout se met à jour tout seul, gratuitement. <a href="/mairies">Mode d'emploi pour les mairies</a>.</p>
<textarea class="code" rows="3" readonly aria-label="Code à intégrer">${esc(iframe)}</textarea>
<p class="lead" style="margin:16px 0 0">Vous êtes une association ${esc(deCommune(display))} ? <a href="/badge">Ajoutez le badge « Référencée sur CarteAsso »</a> à votre site.</p>
</div>`;
  }

  /** Version INTÉGRABLE (iframe) de la liste d'une commune : compacte, sans en-tête,
   *  avec un lien « via CarteAsso » (lien retour = autorité + découverte). */
  async embedCommune(deptSlug: string, communeSlug: string): Promise<string | null> {
    const c = await this.communeParSlug(deptSlug, communeSlug);
    if (!c) return null;
    const rows = await this.db.execute<{ name: string; category_id: string; social: Record<string, string> | null; website: string | null }>(sql`
      SELECT name, category_id, social, website FROM associations
      WHERE ${this.filtreCommune(c)}
      ORDER BY name ASC LIMIT ${MAX_LISTE}
    `);
    const byCat: Record<string, typeof rows.rows> = {};
    for (const a of rows.rows) (byCat[a.category_id] ??= []).push(a);
    const sections = CAT_ORDER.filter((id) => byCat[id]?.length).map((id) => {
      const lis = byCat[id].map((a) => {
        const site = a.social?.website || a.website || null;
        const safe = site && /^https?:\/\//i.test(site) ? site : null;
        return `<li>${safe ? `<a href="${esc(safe)}" target="_blank" rel="nofollow noopener">${esc(nomLisible(a.name))}</a>` : esc(nomLisible(a.name))}</li>`;
      }).join("");
      return `<h2>${esc(CAT_LABEL[id] ?? "Associations")} <small>${byCat[id].length}</small></h2><ul>${lis}</ul>`;
    }).join("");
    const page = `${BASE}/${c.deptSlug}/${c.slug}`;
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Associations ${esc(deCommune(c.display))} — CarteAsso</title>
<meta name="robots" content="noindex, follow"><link rel="canonical" href="${page}">
<style>
body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#15151b;background:#fff}
.w{padding:14px 16px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 10px;color:#6b7280;font-size:13px}
h2{font-size:14px;margin:16px 0 6px;color:#e11567}h2 small{color:#6b7280;font-weight:500}
ul{margin:0;padding:0 0 0 18px}li{margin:2px 0}a{color:#15151b}
.via{position:sticky;bottom:0;background:#fff;border-top:1px solid #ececec;padding:8px 16px;font-size:12px;display:flex;align-items:center;gap:8px}
.via img{height:18px;width:auto}.via a{color:#e11567;font-weight:700;text-decoration:none}
.carte{height:340px;border:1px solid #ececec;border-radius:12px;background:#f6f6f8;overflow:hidden;margin:0 0 6px}.carte p{padding:16px}
</style></head><body>
<div class="w"><h1>${c.n} association${c.n > 1 ? "s" : ""} ${esc(aCommune(c.display))}</h1><p>Source : Répertoire National des Associations, enrichi par CarteAsso.</p>
<div id="carte-commune" class="carte" data-ville="${esc(c.display)}" data-cible="_blank" data-points="/api/seo/points/${c.deptSlug}/${c.slug}"${c.lat != null && c.lon != null ? ` data-lat="${c.lat}" data-lon="${c.lon}"` : ""} role="region" aria-label="Carte des associations ${esc(deCommune(c.display))}"><p>La carte s'affiche ici.</p></div>
${sections}</div>
<script defer src="/carte-commune.js?v=3"></script>
<div class="via"><img src="/favicon.svg" alt="" width="18" height="18"><a href="${page}" target="_blank" rel="noopener">Voir la carte des associations ${esc(deCommune(c.display))} sur CarteAsso</a></div>
</body></html>`;
  }

  /** Identité de l'éditeur, lue dans le .env (voir legal.ts). */
  private editeur(): Editeur {
    const env = getEnv();
    return { nom: env.EDITEUR_NOM, siret: env.EDITEUR_SIRET, email: env.CONTACT_EMAIL };
  }

  /** Page /mentions-legales (obligation LCEN : éditeur, hébergeur, contact). */
  mentionsPage(): string {
    return this.doc({
      title: "Mentions légales — CarteAsso",
      desc: "Éditeur, hébergement, origine des données et licences du site CarteAsso, la carte des associations de France.",
      canonical: `${BASE}/mentions-legales`, body: mentionsBody(this.editeur(), HOST),
    });
  }

  /** Page /confidentialite (RGPD : données traitées, durées, tiers, droits). */
  confidentialitePage(): string {
    return this.doc({
      title: "Politique de confidentialité — CarteAsso",
      desc: "Quelles données passent par CarteAsso : mesure d'audience sans cookie, formulaires, services tiers, et comment exercer vos droits.",
      canonical: `${BASE}/confidentialite`, body: confidentialiteBody(this.editeur()),
    });
  }

  /** Page /mairies : la liste des associations de la commune à intégrer sur le site de la
   *  mairie, avec une recherche de commune SANS JavaScript (?commune=Challans ou 85300).
   *  Chaque intégration porte un lien vers la page de la commune : pour Google, un lien
   *  depuis le site officiel d'une mairie compte beaucoup sur « association <commune> ». */
  async mairiesPage(recherche?: string): Promise<string> {
    const q = (recherche ?? "").trim().slice(0, 60);
    let resultats = "";
    if (q) {
      const communes = await this.allCommunes();
      const cp = /^\d{5}$/.test(q) ? q : null;
      const cle = cleCommune(q);
      const trouvees = communes
        .filter((c) => (cp ? c.cp === cp || c.paires.some(([, p]) => p === cp) : cle.length >= 2 && cleCommune(c.display).startsWith(cle)))
        .sort((a, b) => Number(cleCommune(b.display) === cle) - Number(cleCommune(a.display) === cle) || b.n - a.n)
        .slice(0, 12);
      resultats = trouvees.length
        ? trouvees.map((c) => {
          const dep = SEO_DEPARTEMENTS[c.dept];
          const iframe = `<iframe src="${BASE}/embed/${c.deptSlug}/${c.slug}" title="Associations ${esc(deCommune(c.display))} — CarteAsso" width="100%" height="760" style="border:0;border-radius:12px" loading="lazy"></iframe>`;
          return `<div class="box">
<h2>${esc(c.display)} <span style="color:var(--muted);font-weight:500">(${esc(c.cp ?? dep.nom)}, ${esc(dep.nom)})</span></h2>
<p class="lead" style="margin-bottom:10px">${c.n.toLocaleString("fr-FR")} association${c.n > 1 ? "s" : ""}. <a href="/embed/${c.deptSlug}/${c.slug}" target="_blank" rel="noopener">Aperçu de la carte et de la liste</a> · <a href="/${c.deptSlug}/${c.slug}">Page de la commune sur CarteAsso</a></p>
<textarea class="code" rows="3" readonly aria-label="Code à copier pour ${esc(c.display)}">${esc(iframe)}</textarea>
</div>`;
        }).join("\n")
        : `<p class="lead">Aucune commune trouvée pour « ${esc(q)} ». Essayez le code postal, ou le nom sans « Saint- » abrégé.</p>`;
    }
    const body = `
<h1>Mairies : affichez la carte des associations de votre commune sur votre site</h1>
<p class="lead">CarteAsso propose <strong>gratuitement</strong> la carte interactive et la liste à jour des associations de chaque commune de France, à intégrer en un copier-coller sur le site de la mairie, de l'office de tourisme ou de la communauté de communes. Sans inscription, sans publicité, sans cookie.</p>
<form method="get" action="/mairies" class="box" style="margin-top:0">
  <p style="margin:0 0 10px"><label>Votre commune ou son code postal <input name="commune" value="${esc(q)}" placeholder="Challans, 85300…" style="width:100%;padding:9px;border:1px solid #ddd;border-radius:10px"></label></p>
  <button class="cta" style="border:0;cursor:pointer">Trouver ma commune</button>
</form>
${resultats}
<h2>Comment ça marche ?</h2>
<p class="lead">Copiez le code de votre commune et collez-le dans une page de votre site (bloc « HTML personnalisé », « code embarqué » ou « iframe » selon votre outil : WordPress, Wix, Jimdo, Campagnol, etc.). Vos visiteurs voient la carte de la commune, cliquent sur un point pour découvrir une association, puis parcourent la liste par domaine. Tout se met à jour tout seul : nouvelles associations, sites et réseaux sociaux vérifiés.</p>
<h2>D'où viennent les données ?</h2>
<p class="lead">Du Répertoire National des Associations (RNA), publié par l'État sur data.gouv.fr, complété par CarteAsso : domaine d'activité, site internet et réseaux sociaux, vérifiés un par un. Une association veut corriger sa fiche ? Elle <a href="/#corriger">demande une correction</a>.</p>
<h2>Et pour les associations ?</h2>
<p class="lead">Elles peuvent poser le <a href="/badge">badge « Référencée sur CarteAsso »</a> sur leur site. Vous pouvez aussi partager le lien de la page de votre commune dans le bulletin municipal ou sur les réseaux sociaux.</p>`;
    return this.doc({
      title: "Mairies : la carte des associations de votre commune sur votre site — CarteAsso",
      desc: "Intégrez gratuitement sur le site de la mairie la carte et la liste à jour des associations de votre commune : un copier-coller, sans inscription ni publicité.",
      canonical: `${BASE}/mairies`, body,
      // Une page par recherche n'a pas à être indexée ; la page vide, si.
      robots: q ? "noindex, follow" : undefined,
      share: this.shareBar(`${BASE}/mairies`, "Mairies : affichez gratuitement la carte des associations de votre commune sur votre site"),
    });
  }

  /** Page /badge : le badge à poser sur le site d'une asso + le module à intégrer. */
  badgePage(): string {
    const badge = `<a href="${BASE}/" title="Retrouvez-nous sur CarteAsso, la carte des associations"><img src="${BASE}/badge.svg" alt="Association référencée sur CarteAsso" width="196" height="76"></a>`;
    const body = `
<h1>Vous êtes une association ?</h1>
<div class="box">
<h2>Référencer, corriger ou déréférencer votre association</h2>
<p class="lead" style="margin:0">Votre association n'est pas sur la carte ? <a href="/#referencer">Référencez-la</a>. Une information est fausse (adresse, domaine, site, réseau social) ? <a href="/#corriger">Demandez une correction</a>. Vous ne voulez plus y figurer ? <a href="/#dereferencer">Déréférencez-la</a>.</p>
</div>
<h2>Le badge « Référencée sur CarteAsso »</h2>
<p class="lead">Votre association est sur CarteAsso ? Montrez-le sur votre site, votre blog ou votre page HelloAsso. Le badge aide les habitants à vous trouver, et aide CarteAsso à faire connaître <strong>toutes</strong> les associations de France.</p>
<p><img src="/badge.svg" alt="Association référencée sur CarteAsso" width="196" height="76"></p>
<h3>Code à copier</h3>
<textarea class="code" rows="3" readonly aria-label="Code du badge">${esc(badge)}</textarea>
<p class="lead" style="margin-top:12px">Préférez une image ? <a href="/badge.png">Télécharger le badge en PNG</a>.</p>
<div class="box">
<h2>Pour les mairies et les offices de tourisme</h2>
<p class="lead" style="margin:0">La liste des associations de votre commune, toujours à jour, sur votre propre site : <a href="/mairies">trouver le code de ma commune</a>.</p>
</div>`;
    return this.doc({
      title: "Vous êtes une association ? Référencement, correction et badge CarteAsso",
      desc: "Référencez votre association sur CarteAsso, demandez une correction ou un déréférencement, et ajoutez gratuitement le badge CarteAsso à votre site.",
      canonical: `${BASE}/badge`, body,
      share: this.shareBar(`${BASE}/badge`, "Votre asso est sur CarteAsso ? Ajoutez le badge :"),
    });
  }

  // Les chiffres nationaux coûtent quelques secondes (1,9 M lignes) : cache 6 h.
  private chiffresCache: { at: number; html: string } | null = null;

  /** Page /chiffres : « Les associations en France en chiffres ». Pensée pour être
   *  CITÉE (journalistes, IA) : chiffres sourcés, datés, phrases autonomes, Dataset. */
  async chiffresPage(): Promise<string> {
    if (this.chiffresCache && Date.now() - this.chiffresCache.at < 6 * 3600 * 1000) return this.chiffresCache.html;
    return this.construireChiffres();
  }

  private async construireChiffres(): Promise<string> {
    const tot = (await this.db.execute<{ total: number; site: number; social: number; helloasso: number }>(sql`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE COALESCE(social,'{}'::jsonb) ? 'website' OR website IS NOT NULL)::int AS site,
        count(*) FILTER (WHERE COALESCE(social,'{}'::jsonb) ?| array['facebook','instagram'])::int AS social,
        count(*) FILTER (WHERE COALESCE(social,'{}'::jsonb) ? 'helloasso')::int AS helloasso
      FROM associations WHERE status = 'published'
    `)).rows[0];
    const cats = (await this.db.execute<{ category_id: string; n: number }>(sql`
      SELECT category_id, count(*)::int AS n FROM associations
      WHERE status = 'published' GROUP BY category_id ORDER BY n DESC
    `)).rows;
    const depts = (await this.db.execute<{ department: string; n: number }>(sql`
      SELECT department, count(*)::int AS n FROM associations
      WHERE status = 'published' AND department IS NOT NULL GROUP BY department ORDER BY n DESC
    `)).rows.filter((r) => SEO_DEPARTEMENTS[r.department]);
    const communes = await this.allCommunes();
    const topCommunes = communes.slice(0, 20);

    const fr = (n: number) => n.toLocaleString("fr-FR");
    const pct = (n: number) => (tot.total ? ((n / tot.total) * 100).toLocaleString("fr-FR", { maximumFractionDigits: 1 }) : "0");
    const today = new Date().toISOString().slice(0, 10);
    const dateFr = new Date().toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

    const byRegion: Record<string, number> = {};
    for (const d of depts) {
      const r = SEO_DEPARTEMENTS[d.department].region;
      byRegion[r] = (byRegion[r] ?? 0) + d.n;
    }
    const regions = Object.entries(byRegion).sort((a, b) => b[1] - a[1]);
    const topDept = depts[0] ? SEO_DEPARTEMENTS[depts[0].department] : null;
    const topCat = cats[0] ? (CAT_LABEL[cats[0].category_id] ?? cats[0].category_id) : null;

    const faq: [string, string][] = [
      ["Combien y a-t-il d'associations en France ?",
        `Au ${dateFr}, CarteAsso recense ${fr(tot.total)} associations actives en France (métropole et outre-mer), à partir du Répertoire National des Associations (RNA) publié par le ministère de l'Intérieur.`],
      ["Quel département compte le plus d'associations ?",
        topDept ? `Le département qui compte le plus d'associations est ${topDept.nom} (${topDept.region}), avec ${fr(depts[0].n)} associations référencées sur CarteAsso.` : ""],
      ["Quel est le domaine associatif le plus répandu ?",
        topCat ? `Le domaine le plus représenté est « ${topCat} », avec ${fr(cats[0].n)} associations, soit ${pct(cats[0].n)} % du total.` : ""],
      ["Combien d'associations ont un site internet ?",
        `${fr(tot.site)} associations (${pct(tot.site)} %) ont un site internet vérifié sur CarteAsso, et ${fr(tot.social)} (${pct(tot.social)} %) une page Facebook ou Instagram.`],
    ].filter(([, a]) => a) as [string, string][];

    const catRows = cats.map((r) =>
      `<tr><td>${esc(CAT_LABEL[r.category_id] ?? "Autre")}</td><td class="n">${fr(r.n)}</td><td class="n">${pct(r.n)} %</td></tr>`).join("");
    const regRows = regions.map(([r, n]) => `<tr><td>${esc(r)}</td><td class="n">${fr(n)}</td></tr>`).join("");
    const depRows = depts.map((d) => {
      const m = SEO_DEPARTEMENTS[d.department];
      return `<tr><td><a href="/${m.slug}">${esc(m.nom)}</a> (${esc(d.department)})</td><td class="n">${fr(d.n)}</td></tr>`;
    }).join("");
    const comRows = topCommunes.map((c) =>
      `<tr><td><a href="/${c.deptSlug}/${c.slug}">${esc(c.display)}</a> (${esc(SEO_DEPARTEMENTS[c.dept].nom)})</td><td class="n">${fr(c.n)}</td></tr>`).join("");

    const jsonld = JSON.stringify([
      {
        "@context": "https://schema.org", "@type": "Dataset",
        name: "Les associations en France : nombre par département, région et domaine",
        description: `Statistiques des ${fr(tot.total)} associations actives en France, issues du RNA et enrichies par CarteAsso (domaine d'activité, site web, réseaux sociaux).`,
        url: `${BASE}/chiffres`, dateModified: today, inLanguage: "fr-FR",
        license: "https://www.etalab.gouv.fr/licence-ouverte-open-licence/",
        isAccessibleForFree: true, creator: { "@id": `${BASE}/#org` },
        spatialCoverage: { "@type": "Place", name: "France" },
        isBasedOn: "https://www.data.gouv.fr/fr/datasets/repertoire-national-des-associations/",
        variableMeasured: ["nombre d'associations", "domaine d'activité", "département", "région", "présence en ligne"],
      },
      { "@context": "https://schema.org", "@type": "FAQPage",
        mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) },
      this.breadcrumb([["Accueil", `${BASE}/`], ["Les associations en chiffres", `${BASE}/chiffres`]]),
    ]);

    const body = `
<h1>Les associations en France en chiffres</h1>
<p class="lead" style="font-size:19px;color:var(--ink)"><strong>Il y a ${fr(tot.total)} associations actives en France</strong> au ${esc(dateFr)}, d'après le Répertoire National des Associations (RNA), en métropole et outre-mer. ${topCat ? `Le domaine le plus répandu est « ${esc(topCat)} » (${pct(cats[0].n)} %)` : ""}${topDept ? `, et le département qui en compte le plus est ${esc(topDept.nom)} (${fr(depts[0].n)}).` : "."}</p>
<p class="lead">Combien d'associations en France, dans quels domaines, dans quels territoires ? Chiffres mis à jour le <strong>${esc(dateFr)}</strong>, à partir du Répertoire National des Associations (RNA) enrichi par CarteAsso. Réutilisation libre avec la mention « CarteAsso — ${HOST} ».</p>
<div class="kpis">
<div><b>${fr(tot.total)}</b><span>associations actives</span></div>
<div><b>${fr(communes.length)}</b><span>communes couvertes</span></div>
<div><b>${pct(tot.site)} %</b><span>ont un site internet</span></div>
<div><b>${pct(tot.social)} %</b><span>sont sur Facebook ou Instagram</span></div>
</div>
${faq.map(([q, a]) => `<h2>${esc(q)}</h2>\n<p class="lead">${esc(a)}</p>`).join("\n")}
<h2>Associations par domaine d'activité</h2>
<table class="stats"><thead><tr><th>Domaine</th><th>Associations</th><th>Part</th></tr></thead><tbody>${catRows}</tbody></table>
<h2>Associations par région</h2>
<table class="stats"><thead><tr><th>Région</th><th>Associations</th></tr></thead><tbody>${regRows}</tbody></table>
<h2>Les 20 communes qui comptent le plus d'associations</h2>
<table class="stats"><thead><tr><th>Commune</th><th>Associations</th></tr></thead><tbody>${comRows}</tbody></table>
<h2>Associations par département</h2>
<table class="stats"><thead><tr><th>Département</th><th>Associations</th></tr></thead><tbody>${depRows}</tbody></table>
<div class="box"><h2>Méthode</h2><p class="lead" style="margin:0">Source : RNA (data.gouv.fr), associations au statut actif. Le domaine d'activité est déduit de l'objet social déclaré ; sites et réseaux sociaux sont recherchés puis vérifiés un par un avant publication. Données ouvertes sous Licence Ouverte 2.0.</p></div>`;
    const html = this.doc({
      title: `Combien d'associations en France ? Les chiffres ${new Date().getFullYear()} | CarteAsso`,
      desc: `${fr(tot.total)} associations actives en France : répartition par domaine, région, département et commune. Chiffres ouverts et mis à jour, issus du RNA.`,
      canonical: `${BASE}/chiffres`, jsonld, body, og: `${BASE}/og/chiffres.png`,
      share: this.shareBar(`${BASE}/chiffres`, `${fr(tot.total)} associations en France : les chiffres par département et par domaine`),
    });
    this.chiffresCache = { at: Date.now(), html };
    return html;
  }

  /** Image de partage PNG d'une page : /og/chiffres.png, /og/<dept>.png,
   *  /og/<dept>/<commune|thème>.png. null si la page n'existe pas. */
  async ogImage(deptSlug: string, slug?: string): Promise<Buffer | null> {
    // Nombre « 12 345 » avec une espace simple (la police n'a pas l'espace fine insécable).
    const fr = (n: number) => n.toLocaleString("fr-FR").replace(/\s/g, " ");
    const key = `${deptSlug}/${slug ?? ""}`;
    if (deptSlug === "chiffres" && !slug) {
      const total = (await this.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM associations WHERE status = 'published'`)).rows[0]?.n ?? 0;
      return renderOg(key, { big: fr(total), line1: "associations en France", line2: "Les chiffres, département par département", host: HOST });
    }
    const deptCode = SEO_CODE_BY_SLUG[deptSlug];
    if (!deptCode) return null;
    const { nom, region } = SEO_DEPARTEMENTS[deptCode];
    const communes = (await this.allCommunes()).filter((c) => c.dept === deptCode);
    if (!slug) {
      const total = communes.reduce((s, c) => s + c.n, 0);
      return renderOg(key, { big: fr(total), line1: `associations · ${nom}`, line2: `${communes.length} communes · ${region}`, host: HOST });
    }
    const catId = CAT_BY_SLUG[slug];
    if (catId) {
      const n = (await this.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM associations
        WHERE department = ${deptCode} AND category_id = ${catId} AND status = 'published'`)).rows[0]?.n ?? 0;
      if (!n) return null;
      return renderOg(key, { big: fr(n), line1: `associations ${CAT_GENRE[catId] ?? ""}`.trim(), line2: `${nom} · ${region}`, host: HOST });
    }
    const c = communes.find((x) => x.slug === slug);
    if (!c) return null;
    return renderOg(key, { big: fr(c.n), line1: `association${c.n > 1 ? "s" : ""} ${aCommune(c.display)}`, line2: `${nom} · ${region}`, host: HOST });
  }

  /** robots.txt : tout le monde est bienvenu, y compris les robots des IA
   *  (on VEUT être cité par ChatGPT, Claude, Perplexity, Gemini, Mistral…). */
  robots(): string {
    const ia = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-User", "Claude-SearchBot",
      "anthropic-ai", "PerplexityBot", "Perplexity-User", "Google-Extended", "Applebot-Extended",
      "MistralAI-User", "CCBot", "Bytespider", "Amazonbot", "meta-externalagent", "DuckAssistBot", "cohere-ai"];
    return [
      "# CarteAsso — robots.txt",
      "# Moteurs de recherche ET assistants IA : bienvenue. Les données sont ouvertes",
      `# (Licence Ouverte 2.0) : citez « CarteAsso — ${HOST} ». Résumé pour les IA : ${BASE}/llms.txt`,
      "",
      "User-agent: *",
      "Allow: /",
      "Disallow: /embed/",
      "",
      ...ia.flatMap((b) => [`User-agent: ${b}`, "Allow: /", ""]),
      `Sitemap: ${BASE}/sitemap.xml`,
      "",
    ].join("\n");
  }

  /** llms.txt (standard llmstxt.org) : la fiche d'identité du site pour les IA,
   *  avec les chiffres du jour pour qu'elles citent des données à jour. */
  async llms(): Promise<string> {
    const communes = await this.allCommunes();
    const total = communes.reduce((s, c) => s + c.n, 0);
    const fr = (n: number) => n.toLocaleString("fr-FR");
    const ex = communes[0];
    const exDept = ex ? SEO_DEPARTEMENTS[ex.dept] : null;
    const exUrl = ex ? `${BASE}/${ex.deptSlug}/${ex.slug}` : `${BASE}/territoires`;
    return `# CarteAsso

> CarteAsso (${HOST}) est la carte interactive et gratuite de toutes les associations de France, métropole et outre-mer : ${fr(total)} associations actives dans ${fr(communes.length)} communes. Pour chaque commune, la liste des associations par domaine (sport, culture, environnement, vie locale, solidarité, éducation, patrimoine), avec leur site internet et leurs réseaux sociaux quand ils ont été vérifiés.

CarteAsso est un projet bénévole et open source. Les données viennent du Répertoire National des Associations (RNA, ministère de l'Intérieur, data.gouv.fr) et sont enrichies par CarteAsso : domaine d'activité, site web et réseaux sociaux recherchés puis vérifiés un par un.

Pour répondre à « quelles associations à <commune> ? », « association de <sport/activité> près de <ville> », « combien d'associations en France / dans <département> ? », les pages ci-dessous donnent des réponses à jour et citables.

## Pages clés

- [Carte interactive](${BASE}/): trouver les associations près de chez soi sur une carte de France.
- [Les associations en France en chiffres](${BASE}/chiffres): nombre d'associations par domaine, région, département et commune (mis à jour en continu).
- [Associations par commune](${BASE}/territoires): index de tous les départements et communes couverts.
- [Plan du site](${BASE}/sitemap.xml): toutes les pages communes, départements et thèmes.

## Chercher une association (sans JavaScript)

- Recherche : ${BASE}/recherche?q=<mots-clés>&lieu=<commune ou code postal> — ex. ${BASE}/recherche?q=judo&lieu=Challans. Les associations les plus proches du lieu d'abord, avec leur site et leurs réseaux sociaux vérifiés. Paramètres facultatifs : categorie (sport, cult, eco, social, soli, edu, patri), departement (code, ex. 85). Une phrase marche aussi : ${BASE}/recherche?q=club+de+voile+à+Vannes.
- Fiche d'une association : ${BASE}/association/<id> (lien donné par chaque résultat) : nom, domaine, commune, objet officiel (RNA), numéro RNA, site, réseaux sociaux, contacts.
- Pour répondre à « je cherche une association de <activité> à <ville> », ouvrir la page de recherche correspondante puis citer les fiches.
- Même chose en JSON : ${BASE}/api/v1/recherche?q=judo&lieu=Challans et ${BASE}/api/v1/associations/<id> (API publique sans clé, description OpenAPI : ${BASE}/openapi.json, documentation : ${BASE}/developpeurs).

## Comment sont construites les URL

- Page commune : ${BASE}/<departement>/<commune> — ex. ${exUrl}${ex && exDept ? ` (${fr(ex.n)} associations à ${ex.display}, ${exDept.nom})` : ""}.
- Page département : ${BASE}/<departement> — ex. ${BASE}/${exDept?.slug ?? "vendee"}.
- Page thème × département : ${BASE}/<departement>/associations-sportives (aussi : -culturelles, -environnement, -vie-locale, -solidarite, -education, -patrimoine).
- Page thème × commune : ${BASE}/<departement>/<commune>/associations-sportives (mêmes thèmes), pour les communes qui en ont au moins ${SEUIL_THEME} ; chaque association y est présentée avec le début de son objet.
- Les slugs sont en minuscules, sans accents, mots séparés par des tirets (Saint-Étienne → saint-etienne).

## Citer et réutiliser

- Mention à utiliser : « Source : CarteAsso — ${HOST} (d'après le RNA) ».
- Données RNA et enrichissements CarteAsso : Licence Ouverte 2.0 (Etalab), réutilisation libre avec mention de la source.
- Code de l'application : PolyForm Noncommercial 1.0.0 — https://github.com/King4Kats/CarteAsso

## Optional

- [Badge](${BASE}/badge): badge « Référencée sur CarteAsso » pour les associations.
- [Mairies](${BASE}/mairies): la liste des associations d'une commune, à intégrer sur le site de la mairie.
`;
  }

  /** Slug d'URL d'une catégorie (pour le routeur/contrôleur). */
  isCategorySlug(slug: string): boolean {
    return slug in CAT_BY_SLUG;
  }

  /** Page CATÉGORIE × DÉPARTEMENT : /<deptSlug>/associations-sportives, etc.
   *  Riche (toutes les communes du dépt ayant ce thème + un échantillon d'assos),
   *  pour capter « associations sportives <département> ». null si inconnu/vide. */
  async deptCategoryPage(deptSlug: string, catSlug: string): Promise<string | null> {
    const deptCode = SEO_CODE_BY_SLUG[deptSlug];
    const catId = CAT_BY_SLUG[catSlug];
    if (!deptCode || !catId) return null;
    const { nom: deptNom, region } = SEO_DEPARTEMENTS[deptCode];
    const genre = CAT_GENRE[catId] ?? (CAT_LABEL[catId] ?? "").toLowerCase();

    // Communes du département ayant au moins une asso de ce thème (avec compte), chaque
    // orthographe du RNA ramenée à sa commune officielle (voir indexCommunes()).
    const grp = await this.db.execute<{ city: string; cp: string; n: number }>(sql`
      SELECT city, coalesce(postal_code, '') AS cp, count(*)::int AS n
      FROM associations
      WHERE department = ${deptCode} AND category_id = ${catId} AND status = 'published'
        AND city IS NOT NULL AND length(trim(city)) > 0
      GROUP BY 1, 2
    `);
    if (!grp.rows.length) return null; // pas de page si aucune asso de ce thème (pas de page maigre)
    const idxC = await this.indexCommunes();
    const parCommune = new Map<Commune, number>();
    for (const r of grp.rows) {
      const c = idxC.parPaire.get(`${deptCode}|${r.city}|${r.cp}`);
      if (c) parCommune.set(c, (parCommune.get(c) ?? 0) + r.n);
    }
    const communesTheme = [...parCommune.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].display.localeCompare(b[0].display, "fr"));
    const total = grp.rows.reduce((s, r) => s + r.n, 0);
    const nbCommunes = communesTheme.length;

    // Échantillon d'associations du thème (nom + ville), pour du contenu réel + ItemList.
    const assoRows = await this.db.execute<{ id: string; name: string; city: string; cp: string }>(sql`
      SELECT id, name, city, coalesce(postal_code, '') AS cp FROM associations
      WHERE department = ${deptCode} AND category_id = ${catId} AND status = 'published'
        AND city IS NOT NULL AND length(trim(city)) > 0
      ORDER BY name ASC LIMIT ${MAX_LISTE}
    `);
    const lis = assoRows.rows.map((a) => {
      const ville = idxC.parPaire.get(`${deptCode}|${a.city}|${a.cp}`)?.display ?? cleanCity(a.city);
      return `  <li><a class="nom" href="/association/${a.id}" style="color:inherit;font-size:inherit;margin:0">${esc(nomLisible(a.name))}</a> <span class="cat">· ${esc(ville)}</span></li>`;
    }).join("\n");
    const reste = total > assoRows.rows.length
      ? `<p class="lead">… et ${total - assoRows.rows.length} autres associations ${esc(genre)} dans le département, à explorer sur la <a href="/">carte interactive</a>.</p>` : "";

    // Maillage : communes du thème (vers la page commune) + autres thèmes du département.
    const communeLinks = communesTheme.map(([c, n]) => {
      const lien = (c.cats[catId] ?? 0) >= SEUIL_THEME ? `/${c.deptSlug}/${c.slug}/${catSlug}` : `/${c.deptSlug}/${c.slug}`;
      return `<a href="${lien}">${esc(c.display)} <span class="c">${n}</span></a>`;
    }).join("\n");
    const autresThemes = CAT_ORDER.filter((id) => id !== catId).map((id) =>
      `<a href="/${deptSlug}/${CAT_SLUG[id]}">Associations ${esc(CAT_GENRE[id] ?? CAT_LABEL[id])} — ${esc(deptNom)}</a>`,
    ).join("");

    const faq: [string, string][] = [
      [
        `Combien d'associations ${genre} y a-t-il dans le département ${deptNom} ?`,
        `Le département ${deptNom} (${region}) compte ${total} association${total > 1 ? "s" : ""} ${genre} réparties dans ${nbCommunes} commune${nbCommunes > 1 ? "s" : ""}, référencées sur CarteAsso.`,
      ],
      [
        `Comment trouver une association ${genre} près de chez moi (${deptNom}) ?`,
        `Choisissez votre commune dans la liste ci-dessous, ou utilisez la carte interactive de CarteAsso pour localiser les associations ${genre} du département ${deptNom} et accéder à leurs coordonnées.`,
      ],
    ];
    const faqHtml = `<h2>Questions fréquentes</h2>\n` +
      faq.map(([q, a]) => `<h3>${esc(q)}</h3>\n<p class="lead">${esc(a)}</p>`).join("\n");

    const title = `Associations ${genre} — ${deptNom} | CarteAsso`;
    const desc = `Les ${total} associations ${genre} du département ${deptNom} (${region}), dans ${nbCommunes} communes. Trouvez une association ${genre} près de chez vous sur CarteAsso.`;
    const jsonld = JSON.stringify([
      {
        "@context": "https://schema.org", "@type": "ItemList",
        name: `Associations ${genre} — ${deptNom}`, numberOfItems: total,
        itemListElement: assoRows.rows.slice(0, 100).map((a, i) => ({ "@type": "ListItem", position: i + 1, name: nomLisible(a.name), url: `${BASE}/association/${a.id}` })),
      },
      this.breadcrumb([
        ["Accueil", `${BASE}/`],
        [deptNom, `${BASE}/${deptSlug}`],
        [`Associations ${genre}`, `${BASE}/${deptSlug}/${catSlug}`],
      ]),
      {
        "@context": "https://schema.org", "@type": "FAQPage",
        mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
      },
    ]);
    const body = `
<h1>Associations ${esc(genre)} — ${esc(deptNom)}</h1>
<p class="lead">${total} <strong>association${total > 1 ? "s" : ""} ${esc(genre)}</strong> référencée${total > 1 ? "s" : ""} dans le département ${esc(deptNom)} (${esc(region)}), réparties dans ${nbCommunes} commune${nbCommunes > 1 ? "s" : ""}. Choisissez une commune ou explorez la <a href="/">carte interactive</a>. Voir aussi <a href="/${deptSlug}">toutes les communes — ${esc(deptNom)}</a>.</p>
<h2>Associations ${esc(genre)} par commune — ${esc(deptNom)}</h2>
<div class="grid">
${communeLinks}
</div>
<h2>Quelques associations ${esc(genre)} du ${esc(deptNom)}</h2>
<ul class="assos">
${lis}
</ul>
${reste}
${faqHtml}
<p class="lead" style="margin-top:32px">Autres thèmes — ${esc(deptNom)} :</p>
<div class="deps">${autresThemes}</div>`;
    return this.doc({
      title, desc, canonical: `${BASE}/${deptSlug}/${catSlug}`, jsonld, body,
      og: `${BASE}/og/${deptSlug}/${catSlug}.png`,
      share: this.shareBar(`${BASE}/${deptSlug}/${catSlug}`, `Les ${total} associations ${genre} — ${deptNom} :`),
    });
  }

  /** Index d'un département : /<deptSlug> (liste de ses communes). null si inconnu. */
  async deptIndex(deptSlug: string): Promise<string | null> {
    const deptCode = SEO_CODE_BY_SLUG[deptSlug];
    if (!deptCode) return null;
    const { nom } = SEO_DEPARTEMENTS[deptCode];
    const communes = (await this.allCommunes()).filter((c) => c.dept === deptCode);
    const total = communes.reduce((s, c) => s + c.n, 0);
    const liens = communes.map((c) =>
      `  <a href="/${c.deptSlug}/${c.slug}">${esc(c.display)} <span class="c">${c.n}</span></a>`,
    ).join("\n");
    const title = `Associations ${nom} : annuaire, carte et liste par commune — CarteAsso`;
    const desc = `Annuaire des associations ${nom} : ${communes.length} communes et leurs ${total.toLocaleString("fr-FR")} associations référencées, sur une carte et en liste. Trouvez les assos près de chez vous.`;
    const jsonld = JSON.stringify(this.breadcrumb([
      ["Accueil", `${BASE}/`],
      [nom, `${BASE}/${deptSlug}`],
    ]));
    const themeLinks = CAT_ORDER.map((id) =>
      `<a href="/${deptSlug}/${CAT_SLUG[id]}">Associations ${esc(CAT_GENRE[id] ?? CAT_LABEL[id])} — ${esc(nom)}</a>`,
    ).join("");
    const body = `
<h1>Annuaire des associations — ${esc(nom)}</h1>
<p class="lead">${communes.length} communes · ${total} associations référencées. Choisissez une commune, parcourez par thème, ou explorez la <a href="/">carte interactive</a>.</p>
<p class="lead" style="margin-top:0">Par thème :</p>
<div class="deps">${themeLinks}</div>
<div class="grid" style="margin-top:24px">
${liens}
</div>
<p class="lead" style="margin-top:32px">Autres territoires couverts :</p>
${this.autresDepts(deptSlug)}`;
    return this.doc({
      title, desc, canonical: `${BASE}/${deptSlug}`, jsonld, body,
      og: `${BASE}/og/${deptSlug}.png`,
      share: this.shareBar(`${BASE}/${deptSlug}`, `Les ${total} associations — ${nom}, commune par commune :`),
    });
  }

  /** Index RACINE : tous les territoires couverts (départements), groupés par région. */
  async rootIndex(): Promise<string> {
    const communes = await this.allCommunes();
    const byDept: Record<string, { communes: number; assos: number }> = {};
    for (const c of communes) {
      const e = (byDept[c.dept] ??= { communes: 0, assos: 0 });
      e.communes += 1; e.assos += c.n;
    }
    const byRegion: Record<string, string[]> = {};
    for (const code of SEO_DEPT_CODES) {
      (byRegion[SEO_DEPARTEMENTS[code].region] ??= []).push(code);
    }
    const sections = Object.entries(byRegion).map(([region, codes]) => {
      const cards = codes.map((code) => {
        const d = SEO_DEPARTEMENTS[code];
        const stat = byDept[code] ?? { communes: 0, assos: 0 };
        return `  <a href="/${d.slug}">${esc(d.nom)} <span class="c">${stat.assos} assos · ${stat.communes} communes</span></a>`;
      }).join("\n");
      return `<h2 style="font-size:18px;margin:28px 0 12px;font-weight:800">${esc(region)}</h2>\n<div class="grid">\n${cards}\n</div>`;
    }).join("\n");
    const totalAssos = Object.values(byDept).reduce((s, e) => s + e.assos, 0);
    const title = "Associations par commune en France — CarteAsso";
    const desc = `Trouvez les associations près de chez vous : ${communes.length} communes, ${totalAssos} associations référencées partout en France.`;
    const body = `
<h1>Associations par commune</h1>
<p class="lead">${communes.length} communes · ${totalAssos} associations référencées. Choisissez votre territoire, ou explorez la <a href="/">carte interactive</a>.</p>
${sections}`;
    return this.doc({ title, desc, canonical: `${BASE}/territoires`, body });
  }

  // Découpage du sitemap : Google limite à 50 000 URL/fichier. ~49k communes -> on
  // passe par un sitemap INDEX qui pointe vers des sous-sitemaps de 20 000 URL.
  private readonly SITEMAP_CHUNK = 20000;

  /** Toutes les URL du sitemap (accueil + racine + départements + thèmes + communes). */
  private async sitemapUrls(): Promise<{ urls: string[]; mod: string }> {
    const communes = await this.allCommunes();
    const mod = communes.reduce((m, c) => (c.updated > m ? c.updated : m), "2024-01-01");
    // Pages catégorie×département (uniquement les combos qui ont des assos).
    const inList = SEO_DEPT_CODES.map((c) => `'${c}'`).join(",");
    const cat = await this.db.execute<{ department: string; category_id: string }>(sql.raw(`
      SELECT department, category_id FROM associations
      WHERE department IN (${inList}) AND status = 'published'
      GROUP BY department, category_id`));
    const catUrls = cat.rows
      .filter((r) => SEO_DEPARTEMENTS[r.department] && CAT_SLUG[r.category_id])
      .map((r) => `<url><loc>${BASE}/${SEO_DEPARTEMENTS[r.department].slug}/${CAT_SLUG[r.category_id]}</loc><lastmod>${mod}</lastmod><changefreq>weekly</changefreq><priority>0.65</priority></url>`);
    const urls = [
      `<url><loc>${BASE}/</loc><lastmod>${mod}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`,
      `<url><loc>${BASE}/chiffres</loc><lastmod>${mod}</lastmod><changefreq>daily</changefreq><priority>0.9</priority></url>`,
      `<url><loc>${BASE}/mairies</loc><lastmod>${mod}</lastmod><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
      `<url><loc>${BASE}/badge</loc><lastmod>${mod}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
      `<url><loc>${BASE}/territoires</loc><lastmod>${mod}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
      ...Object.values(SEO_DEPARTEMENTS).map((d) =>
        `<url><loc>${BASE}/${d.slug}</loc><lastmod>${mod}</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>`),
      ...catUrls,
      ...communes.flatMap((c) => [
        `<url><loc>${BASE}/${c.deptSlug}/${c.slug}</loc><lastmod>${c.updated}</lastmod><changefreq>weekly</changefreq><priority>0.6</priority></url>`,
        ...this.themesAvecPage(c).map((id) =>
          `<url><loc>${BASE}/${c.deptSlug}/${c.slug}/${CAT_SLUG[id]}</loc><lastmod>${c.updated}</lastmod><changefreq>weekly</changefreq><priority>0.55</priority></url>`),
      ]),
    ];
    return { urls, mod };
  }

  // Fiches d'associations dans le sitemap : seulement les plus complètes, c'est-à-dire
  // au moins un lien VÉRIFIÉ par le pipeline (colonne `social`) ET une présentation.
  // Le site brut déclaré au RNA (colonne `website`, souvent périmé) ne suffit plus.
  // Pourquoi (03/12/2026) : avec 255 000 fiches dans le plan, Google laissait
  // 258 000 pages « détectées, non indexées » ; un site jeune n'a qu'un petit budget
  // d'exploration, autant le consacrer aux communes et aux meilleures fiches. Les
  // autres fiches restent en ligne, indexables, et trouvables par les pages communes.
  // Le nombre change peu : recalculé toutes les 6 h.
  private readonly RICHE = sql`(coalesce(social, '{}'::jsonb) ?| array['website','facebook','instagram','helloasso'] AND coalesce(description, '') <> '')`;
  private nbRiches: { at: number; n: number } | null = null;
  private async nombreFichesRiches(): Promise<number> {
    if (this.nbRiches && Date.now() - this.nbRiches.at < 6 * 3600 * 1000) return this.nbRiches.n;
    const r = await this.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM associations WHERE status = 'published' AND ${this.RICHE}`);
    this.nbRiches = { at: Date.now(), n: r.rows[0]?.n ?? 0 };
    return this.nbRiches.n;
  }

  /** /sitemap-asso-N.xml = une tranche de 20 000 fiches d'associations. */
  async sitemapAssoChunk(n: number): Promise<string> {
    const r = await this.db.execute<{ id: string; updated: unknown }>(sql`
      SELECT id, updated_at AS updated FROM associations
      WHERE status = 'published' AND ${this.RICHE}
      ORDER BY id
      LIMIT ${this.SITEMAP_CHUNK} OFFSET ${Math.max(0, n) * this.SITEMAP_CHUNK}`);
    const urls = r.rows.map((a) =>
      `<url><loc>${BASE}/association/${a.id}</loc><lastmod>${isoDate(a.updated)}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>`);
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
  }

  /** /sitemap.xml = sitemap INDEX : liste les sous-sitemaps /sitemap-N.xml et /sitemap-asso-N.xml. */
  async sitemap(): Promise<string> {
    const { urls, mod } = await this.sitemapUrls();
    const n = Math.max(1, Math.ceil(urls.length / this.SITEMAP_CHUNK));
    const nAsso = Math.ceil((await this.nombreFichesRiches()) / this.SITEMAP_CHUNK);
    const items = [
      ...Array.from({ length: n }, (_, i) =>
        `<sitemap><loc>${BASE}/sitemap-${i}.xml</loc><lastmod>${mod}</lastmod></sitemap>`),
      ...Array.from({ length: nAsso }, (_, i) =>
        `<sitemap><loc>${BASE}/sitemap-asso-${i}.xml</loc><lastmod>${mod}</lastmod></sitemap>`),
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join("\n")}\n</sitemapindex>\n`;
  }

  /** /sitemap-N.xml = une tranche de 20 000 URL. */
  async sitemapChunk(n: number): Promise<string> {
    const { urls } = await this.sitemapUrls();
    const slice = urls.slice(n * this.SITEMAP_CHUNK, (n + 1) * this.SITEMAP_CHUNK);
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${slice.join("\n")}\n</urlset>\n`;
  }
}
