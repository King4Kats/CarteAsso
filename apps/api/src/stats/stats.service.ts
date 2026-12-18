/**
 * Service "Stats" : c'est ici qu'on calcule les chiffres affichés sur la carte
 * (combien d'associations au total, combien sont géolocalisées, ont un site web,
 * un Facebook, etc.). Il interroge la base PostgreSQL avec une seule requête SQL,
 * puis transforme le résultat en nombres + pourcentages prêts à afficher.
 */
import { Inject, Injectable, OnModuleInit } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { DB, type Db } from "../db/db.module";

const CACHE_TTL = 1000 * 60 * 5; // 5 minutes en millisecondes

@Injectable()
export class StatsService implements OnModuleInit {
  private cacheStats: { data: any; exp: number } | null = null;
  private cacheProgress: { data: any; exp: number } | null = null;
  private cacheTerritory: { data: any; exp: number } | null = null;

  // On reçoit ici l'accès à la base de données (db), fourni automatiquement par NestJS.
  constructor(@Inject(DB) private readonly db: Db) {}

  // Pré-calcule les stats en arrière-plan au démarrage du serveur, puis les RECALCULE
  // toutes les 4 min (avant l'expiration des 5 min). Les visiteurs lisent toujours le
  // dernier résultat en mémoire : ils n'attendent jamais le calcul (plusieurs secondes).
  //
  // Le dernier résultat est AUSSI rangé en base (table stats_instantane) et relu ici avant
  // que l'API n'accepte des visiteurs. Avant le 05/12/2026, la mémoire repartait vide à
  // chaque redémarrage (chaque déploiement) : le recalcul prend plusieurs dizaines de
  // secondes, et pendant ce temps la carte de l'accueil n'avait plus aucune région colorée
  // ni de panneau « en direct ». Le résultat relu est marqué périmé : il est servi tout de
  // suite et recalculé en arrière-plan.
  async onModuleInit() {
    await this.relireInstantanes();
    this.warmupCaches();
    setInterval(() => this.warmupCaches(), 1000 * 60 * 4);
  }

  private async relireInstantanes(): Promise<void> {
    try {
      await this.db.execute(sql`CREATE TABLE IF NOT EXISTS stats_instantane (
        genre text PRIMARY KEY, donnees jsonb NOT NULL, calcule_le timestamptz NOT NULL DEFAULT now())`);
      const r = await this.db.execute<{ genre: string; donnees: any }>(sql`SELECT genre, donnees FROM stats_instantane`);
      for (const { genre, donnees } of r.rows) {
        const c = { data: donnees, exp: 0 }; // périmé : servi, puis recalculé aussitôt
        if (genre === "stats") this.cacheStats = c;
        else if (genre === "progress") this.cacheProgress = c;
        else if (genre === "territory") this.cacheTerritory = c;
      }
    } catch (err) {
      console.error("Relecture des stats enregistrées :", err); // on recalculera, comme avant
    }
  }

  // Range le dernier résultat en base (sans attendre : un échec ne gêne pas les visiteurs).
  private enregistrer(genre: "stats" | "progress" | "territory", donnees: unknown): void {
    this.db.execute(sql`INSERT INTO stats_instantane (genre, donnees, calcule_le)
        VALUES (${genre}, ${JSON.stringify(donnees)}::jsonb, now())
        ON CONFLICT (genre) DO UPDATE SET donnees = EXCLUDED.donnees, calcule_le = now()`)
      .catch((err) => console.error(`Enregistrement des stats (${genre}) :`, err));
  }

  private async warmupCaches() {
    try {
      await Promise.all([
        this.refresh("stats"),
        this.refresh("progress"),
        this.refresh("territory"),
      ]);
    } catch (err) {
      console.error("Erreur lors du pré-calcul des stats:", err);
    }
  }

  // Lance (ou réutilise s'il tourne déjà) le recalcul d'un cache.
  private refresh(kind: "stats" | "progress" | "territory"): Promise<any> {
    if (kind === "stats") {
      return (this.pendingStats ??= this.forceGetStats().finally(() => { this.pendingStats = null; }));
    }
    if (kind === "progress") {
      return (this.pendingProgress ??= this.forceGetProgress().finally(() => { this.pendingProgress = null; }));
    }
    return (this.pendingTerritory ??= this.forceGetByTerritory().finally(() => { this.pendingTerritory = null; }));
  }

  // « Stale-while-revalidate » : s'il existe un résultat en mémoire, on le renvoie TOUT DE
  // SUITE, même un peu périmé, et on relance le calcul en arrière-plan s'il a expiré.
  // On n'attend le calcul que la toute première fois (aucun résultat encore en mémoire).
  private serve(cache: { data: any; exp: number } | null, kind: "stats" | "progress" | "territory") {
    if (!cache) return this.refresh(kind);
    if (Date.now() >= cache.exp) this.refresh(kind).catch((err) => console.error(`Recalcul ${kind}:`, err));
    return cache.data;
  }

  private pendingStats: Promise<any> | null = null;
  async getStats() {
    return this.serve(this.cacheStats, "stats");
  }

  private async forceGetStats() {
    const rows = await this.db.execute<{
      total: number;
      geolocalisees: number;
      avec_description: number;
      avec_website: number;
      avec_facebook: number;
      avec_linkedin: number;
      avec_instagram: number;
      avec_social: number;
      enrichies: number;
    }>(sql`
      -- count(*) FILTER (WHERE ...) = compte seulement les lignes qui remplissent une condition.
      -- L'opérateur "?" teste si une clé existe dans la colonne "social" (un champ jsonb = du JSON
      -- stocké en base). On ne compte que les associations "published" (publiées, donc visibles).
      SELECT
        count(*)::int                                                          AS total,
        count(*) FILTER (WHERE location IS NOT NULL)::int                     AS geolocalisees,
        count(*) FILTER (WHERE description IS NOT NULL)::int                  AS avec_description,
        count(*) FILTER (WHERE social ? 'website')::int                       AS avec_website,
        count(*) FILTER (WHERE social ? 'facebook')::int                      AS avec_facebook,
        count(*) FILTER (WHERE social ? 'linkedin')::int                      AS avec_linkedin,
        count(*) FILTER (WHERE social ? 'instagram')::int                     AS avec_instagram,
        count(*) FILTER (WHERE social != '{}'::jsonb)::int                    AS avec_social,
        count(*) FILTER (WHERE meta ? 'enrichedAt')::int                      AS enrichies
      FROM associations
      WHERE status = 'published'
    `);

    // La requête ne renvoie qu'une seule ligne de totaux : on la récupère ici.
    const r = rows.rows[0]!;
    const total = r.total;

    // Pour chaque indicateur on renvoie n (le nombre brut) et pct (le pourcentage par rapport au total).
    const res = {
      total,
      geolocalisees:    { n: r.geolocalisees,    pct: pct(r.geolocalisees, total) },
      avecDescription:  { n: r.avec_description, pct: pct(r.avec_description, total) },
      avecWebsite:      { n: r.avec_website,      pct: pct(r.avec_website, total) },
      avecFacebook:     { n: r.avec_facebook,     pct: pct(r.avec_facebook, total) },
      avecLinkedin:     { n: r.avec_linkedin,      pct: pct(r.avec_linkedin, total) },
      avecInstagram:    { n: r.avec_instagram,    pct: pct(r.avec_instagram, total) },
      avecSocial:       { n: r.avec_social,       pct: pct(r.avec_social, total) },
      enrichies:        { n: r.enrichies,         pct: pct(r.enrichies, total) },
      ficheVide:        { n: total - r.avec_social, pct: pct(total - r.avec_social, total) },
    };
    this.cacheStats = { data: res, exp: Date.now() + CACHE_TTL };
    this.enregistrer("stats", res);
    return res;
  }

  /** Enregistre un hit de fréquentation anonyme (kind='page'|'region'). */
  async track(visitor: string, kind: string, pathStr: string | null, dept: string | null) {
    await this.db.execute(sql`
      INSERT INTO visits (kind, path, dept, visitor)
      VALUES (${kind}, ${pathStr}, ${dept}, ${visitor})
    `);
  }

  // Reliquat de travail ("fiches à faire", mêmes conditions que target_dept.py /
  // discover_targeted.py) PAR département, en UNE requête groupée.
  private async deptWorkload(): Promise<Map<string, { reste: number; total: number }>> {
    const codes = DEPT_ORDER.map(([c]) => `'${c}'`).join(", ");
    const rows = await this.db.execute<{ department: string; inwork: number; total: number }>(
      sql.raw(`
        SELECT department, count(*)::int AS total, count(*) FILTER (WHERE location IS NOT NULL
          AND created_at < '${DEBUT_MISES_A_JOUR_MENSUELLES}' AND (
          (meta->'discovery') IS NULL
          OR ((meta->>'fbTargetedAt') IS NULL AND NOT (COALESCE(social,'{}'::jsonb) ? 'facebook')
              AND NOT (COALESCE(meta->'discovery'->'socialCandidates','[]'::jsonb) @> '[{"platform":"facebook"}]'::jsonb))
          OR ((meta->>'igTargetedAt') IS NULL AND NOT (COALESCE(social,'{}'::jsonb) ? 'instagram')
              AND NOT (COALESCE(meta->'discovery'->'socialCandidates','[]'::jsonb) @> '[{"platform":"instagram"}]'::jsonb))
          OR ((meta->>'webTargetedAt') IS NULL AND NOT (COALESCE(social,'{}'::jsonb) ? 'website'))
          OR ((meta->>'helloassoCheckedAt') IS NULL AND NOT (COALESCE(social,'{}'::jsonb) ? 'helloasso')
              AND NOT (COALESCE(meta->'discovery'->'socialCandidates','[]'::jsonb) @> '[{"platform":"helloasso"}]'::jsonb))
        ))::int AS inwork
        FROM associations
        WHERE department IN (${codes})
        GROUP BY department
      `),
    );
    const m = new Map<string, { reste: number; total: number }>();
    for (const r of rows.rows) m.set(r.department, { reste: r.inwork, total: r.total });
    return m;
  }

  // Territoire « en cours » + liste des terminés, calculés PAR département (robuste).
  // Un département compte comme "terminé" (carte: vert) dès que son reliquat passe SOUS
  // le seuil de tolérance. Pourquoi un seuil : certaines fiches restent bloquées "à faire"
  // à vie (recherche DDG qui a échoué sans poser son marqueur) ; sans tolérance, un tel
  // résidu en tête de liste masquerait tous les départements suivants déjà finis et
  // figerait le "territoire en cours" sur un département quasi terminé.
  // Département où la recherche des liens a VRAIMENT tourné ces 2 dernières heures (le plus
  // de fiches traitées). Le 05/12/2026, le panneau annonçait la Loire-Atlantique (54 fiches
  // bloquées, au-dessus du seuil) alors que le runner travaillait en Seine-et-Marne.
  // Requête lourde (≈ 13 s : lecture du JSON de toutes les fiches) : gardée 15 minutes.
  private cacheDirect: { code: string | null; exp: number } | null = null;
  private async deptEnDirect(): Promise<string | null> {
    if (this.cacheDirect && this.cacheDirect.exp > Date.now()) return this.cacheDirect.code;
    const code = await this.calculerDeptEnDirect();
    this.cacheDirect = { code, exp: Date.now() + 15 * 60 * 1000 };
    return code;
  }

  private async calculerDeptEnDirect(): Promise<string | null> {
    const codes = DEPT_ORDER.map(([c]) => `'${c}'`).join(", ");
    const rows = await this.db.execute<{ department: string; n: number }>(
      sql.raw(`
        SELECT department, count(*)::int AS n
        FROM associations
        WHERE department IN (${codes})
          AND meta ?| array['fbTargetedAt','igTargetedAt','webTargetedAt','helloassoCheckedAt']
          AND greatest((meta->>'fbTargetedAt')::timestamptz, (meta->>'igTargetedAt')::timestamptz,
                       (meta->>'webTargetedAt')::timestamptz, (meta->>'helloassoCheckedAt')::timestamptz)
              > now() - interval '2 hours'
        GROUP BY department
        ORDER BY n DESC
        LIMIT 1
      `),
    );
    return rows.rows[0]?.department ?? null;
  }

  private async activeDept(): Promise<{ code: string; nom: string; next: string; done: string[] }> {
    const [work, enDirect] = await Promise.all([this.deptWorkload(), this.deptEnDirect()]);
    // Encore du travail = un reliquat au-dessus de la tolérance, qui grandit avec le
    // département : 50 fiches, ou 1 % des fiches si c'est plus (voir RESIDU_TOLERE).
    const aFaire = (c: string) => {
      const w = work.get(c);
      return !!w && w.reste > Math.max(RESIDU_TOLERE, w.total * RESIDU_TOLERE_PART);
    };
    // Terminés = TOUS les dépts sous le seuil (indépendamment de leur position dans l'ordre).
    const done = DEPT_ORDER.filter(([c]) => !aFaire(c)).map(([c]) => c);
    // En priorité : là où la recherche tourne en ce moment. Sinon (runner arrêté), l'ancien
    // calcul : 1er département de l'ordre qui a encore du travail.
    const iDirect = enDirect ? DEPT_ORDER.findIndex(([c]) => c === enDirect) : -1;
    if (iDirect !== -1) {
      const [code, nom] = DEPT_ORDER[iDirect];
      const suivant = DEPT_ORDER.find(([c], i) => i > iDirect && aFaire(c));
      return { code, nom, next: suivant?.[1] ?? "—", done: done.filter((c) => c !== code) };
    }
    // Actif = 1er dépt de l'ordre avec un VRAI reste de travail (> seuil) = le front réel.
    const idx = DEPT_ORDER.findIndex(([c]) => aFaire(c));
    if (idx === -1) {
      const last = DEPT_ORDER[DEPT_ORDER.length - 1];
      return { code: last[0], nom: last[1], next: "—", done: DEPT_ORDER.slice(0, -1).map((d) => d[0]) };
    }
    const [code, nom] = DEPT_ORDER[idx];
    const nextEntry = DEPT_ORDER.find(([c], i) => i > idx && aFaire(c));
    return { code, nom, next: nextEntry?.[1] ?? "—", done };
  }

  // Avancement des passes ciblées par plateforme (même calcul que progress.py) :
  // scannées / restantes / validées / %, pour l'afficher en direct sur l'accueil.
  private pendingProgress: Promise<any> | null = null;
  async getProgress() {
    return this.serve(this.cacheProgress, "progress");
  }

  private async forceGetProgress() {
    const active = await this.activeDept();
    const parts: string[] = [];
    for (const p of PLATEFORMES) {
      // "restantes" = exactement les conditions de fetch_pending de discover_targeted.py.
      const rest = [
        "location IS NOT NULL",
        `NOT (COALESCE(social,'{}'::jsonb) ? '${p.col}')`,
        `(meta ? '${p.marker}') IS NOT TRUE`,
      ];
      if (p.social) {
        rest.push(`NOT (COALESCE(meta->'discovery'->'socialCandidates','[]'::jsonb) @> '[{"platform":"${p.key}"}]'::jsonb)`);
      }
      parts.push(`count(*) FILTER (WHERE meta ? '${p.marker}')::int AS ${p.key}_scan`);
      parts.push(`count(*) FILTER (WHERE ${rest.join(" AND ")})::int AS ${p.key}_rest`);
      parts.push(`count(*) FILTER (WHERE social ? '${p.col}')::int AS ${p.key}_val`);
    }
    parts.push(`count(*) FILTER (WHERE (meta->'discovery') IS NOT NULL)::int AS ai_total`);
    parts.push(`count(*) FILTER (WHERE (meta->>'verifiedAt') IS NOT NULL)::int AS ai_verified`);
    parts.push("count(*)::int AS total");
    // Scopé au département ACTIF (calculé dynamiquement) : le suivi suit le pipeline.
    const rows = await this.db.execute<Record<string, number>>(
      sql.raw(`SELECT ${parts.join(", ")} FROM associations WHERE department = '${active.code}'`),
    );
    const d = rows.rows[0]!;
    const res = {
      territory: active.nom,
      territoryCode: active.code,
      done: active.done,        // codes des départements déjà terminés (carte: vert)
      next: active.next,
      total: d.total,
      aiVerification: {
        total: d.ai_total,
        verified: d.ai_verified,
        pct: d.ai_total ? Math.round((d.ai_verified / d.ai_total) * 1000) / 10 : 100,
      },
      platforms: PLATEFORMES.map((p) => {
        const scanned = d[`${p.key}_scan`];
        const remaining = d[`${p.key}_rest`];
        const denom = scanned + remaining;
        return {
          key: p.key,
          label: p.label,
          scanned,
          remaining,
          validated: d[`${p.key}_val`],
          pct: denom ? Math.round((scanned / denom) * 1000) / 10 : 100,
        };
      }),
    };
    this.cacheProgress = { data: res, exp: Date.now() + CACHE_TTL };
    this.enregistrer("progress", res);
    return res;
  }

  // Stats par DÉPARTEMENT (pour le "détail par territoire") : total + couverture des
  // liens. Le front regroupe ensuite par région via la table COVERED (nom + région).
  private pendingTerritory: Promise<any> | null = null;
  async getByTerritory() {
    return this.serve(this.cacheTerritory, "territory");
  }

  private async forceGetByTerritory() {
    const rows = await this.db.execute<{
      department: string; total: number; geo: number;
      web: number; fb: number; ig: number; soc: number;
    }>(sql`
      SELECT department,
        count(*)::int                                       AS total,
        count(*) FILTER (WHERE location IS NOT NULL)::int    AS geo,
        count(*) FILTER (WHERE social ? 'website')::int      AS web,
        count(*) FILTER (WHERE social ? 'facebook')::int     AS fb,
        count(*) FILTER (WHERE social ? 'instagram')::int    AS ig,
        count(*) FILTER (WHERE social <> '{}'::jsonb)::int   AS soc
      FROM associations
      WHERE status = 'published' AND department IS NOT NULL
      GROUP BY department
      ORDER BY count(*) DESC
    `);
    const res = rows.rows.map((r) => ({
      department: r.department,
      total: r.total,
      geolocalisees: r.geo,
      avecWebsite: r.web,
      avecFacebook: r.fb,
      avecInstagram: r.ig,
      avecSocial: r.soc,
    }));
    this.cacheTerritory = { data: res, exp: Date.now() + CACHE_TTL };
    this.enregistrer("territory", res);
    return res;
  }
}

// Ordre d'enrichissement (DOIT refléter .targets des VPS). Le territoire « en cours »
// est calculé DYNAMIQUEMENT (premier dépt de la liste qui a encore du travail, même
// logique que target_dept.py) -> le site et le mail suivent le pipeline tout seuls,
// sans rien changer à la main quand on bascule de département.
const DEPT_ORDER: [string, string][] = [
  ["85", "Vendée"], ["46", "Lot"], ["12", "Aveyron"], ["09", "Ariège"], ["11", "Aude"],
  ["30", "Gard"], ["31", "Haute-Garonne"], ["32", "Gers"], ["48", "Lozère"],
  ["65", "Hautes-Pyrénées"], ["66", "Pyrénées-Orientales"], ["81", "Tarn"], ["82", "Tarn-et-Garonne"],
  // Pays de la Loire (Vendée 85 déjà traitée, en tête de liste)
  ["44", "Loire-Atlantique"], ["49", "Maine-et-Loire"], ["53", "Mayenne"], ["72", "Sarthe"],
  // Normandie
  ["14", "Calvados"], ["27", "Eure"], ["50", "Manche"], ["61", "Orne"], ["76", "Seine-Maritime"],
  // Île-de-France
  ["75", "Paris"], ["77", "Seine-et-Marne"],
  // 05/12/2026 : Hérault (oublié de l'Occitanie), la Bretagne puis l'outre-mer, avant la fin
  // de l'Île-de-France. Outre-mer : les 5 DROM seulement, les seuls que connaît departements.py
  // des scripts de recherche (pas encore 975, 986, 987, 988).
  ["34", "Hérault"], ["35", "Ille-et-Vilaine"], ["22", "Côtes-d'Armor"], ["56", "Morbihan"], ["29", "Finistère"],
  ["971", "Guadeloupe"], ["972", "Martinique"], ["973", "Guyane"], ["974", "La Réunion"], ["976", "Mayotte"],
  ["78", "Yvelines"], ["91", "Essonne"],
  ["92", "Hauts-de-Seine"], ["93", "Seine-Saint-Denis"], ["94", "Val-de-Marne"], ["95", "Val-d'Oise"],
];
// Seuil de tolérance des résidus : un département dont le reliquat de "fiches à faire"
// est <= à ce nombre est considéré terminé (vert). Couvre les fiches bloquées à vie
// (recherche DDG échouée sans marqueur) sans figer l'affichage. Un département réellement
// en cours a des centaines/milliers de fiches restantes, très au-dessus de ce seuil.
const RESIDU_TOLERE = 50;
// … ou 1 % des fiches du département si c'est plus. Avec 50 fixes, les gros départements
// restaient bleus pour rien : le 05/12/2026, la Loire-Atlantique (67 fiches bloquées sur
// 37 261), le Maine-et-Loire (104), la Sarthe (124), le Calvados (94), l'Eure (53).
const RESIDU_TOLERE_PART = 0.01;
// Les fiches arrivées par les mises à jour mensuelles du RNA et d'AMALIA (la première le
// 15/12/2026) ne comptent pas dans ce reliquat. Ce jour-là, 32 164 nouvelles associations
// sont arrivées dans tous les départements (Vendée : 303, Paris : 3 270). Le runner ne
// revient jamais sur un département déjà parcouru : toute la carte était repassée en bleu
// (un seul département vert) alors que le stock d'origine était bien traité. Le vert veut
// donc dire « stock d'origine traité » ; les nouvelles fiches sont recherchées quand le
// runner repasse sur le département.
const DEBUT_MISES_A_JOUR_MENSUELLES = "2026-12-15";

// Plateformes suivies par les passes ciblées (mêmes marqueurs/conditions que
// discover_targeted.py et progress.py). `social: true` = passe réseau social.
const PLATEFORMES = [
  { key: "instagram", label: "Instagram", col: "instagram", marker: "igTargetedAt", social: true },
  { key: "facebook", label: "Facebook", col: "facebook", marker: "fbTargetedAt", social: true },
  { key: "helloasso", label: "HelloAsso", col: "helloasso", marker: "helloassoCheckedAt", social: true },
  { key: "website", label: "Site web", col: "website", marker: "webTargetedAt", social: false },
] as const;

// Calcule un pourcentage arrondi à un chiffre après la virgule (ex: 42.7).
// Protège contre la division par zéro (si aucune association, on renvoie 0).
function pct(n: number, total: number): number {
  return total === 0 ? 0 : Math.round((n / total) * 1000) / 10;
}
