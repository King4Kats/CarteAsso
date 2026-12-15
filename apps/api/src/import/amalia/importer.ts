/**
 * Import du registre des associations d'Alsace-Moselle (portail AMALIA).
 *
 * En Moselle (57), dans le Bas-Rhin (67) et le Haut-Rhin (68), les associations relèvent du
 * droit local : elles sont inscrites au registre des associations tenu par les tribunaux, et
 * NON au Répertoire National des Associations (RNA). Le RNA national n'en contient donc
 * presque aucune (25 fiches sur ces trois départements avant cet import, contre ~77 000
 * associations inscrites au registre).
 *
 * Depuis l'ouverture du portail AMALIA (novembre 2024), ce registre est publié en données
 * ouvertes sur data.gouv.fr par l'EPELFI (Établissement public d'exploitation du livre
 * foncier informatisé), un jeu de données par département, en Licence Ouverte 2.0, mis à
 * jour chaque mois. C'est la même licence que le RNA : CarteAsso peut les réutiliser.
 *
 * Ce fichier lit un de ces CSV, garde les associations INSCRITES (les dissoutes, radiées et
 * non conformes sont écartées, comme les dissoutes du RNA), devine la catégorie, géocode
 * l'adresse via la Base Adresse Nationale, puis enregistre dans la table « associations ».
 * Le numéro AMALIA (ex. A2011SCM000056) tient lieu de rna_id : c'est l'identifiant stable
 * de l'association au registre, et relancer l'import ne crée pas de doublons.
 *
 * Même logique que l'import RNA (./rna/importer.ts) ; seule la lecture du fichier change.
 */
import * as fs from "node:fs";
import { parse } from "csv-parse";
import { Pool } from "pg";
import { getEnv } from "../../config/env";
import { departmentFromPostalCode, regionFromDepartment } from "../../geo/regions";
import { classify } from "../rna/classifier";
import { geocodeBatch, geocodeOne, type LigneAGeocoder } from "../geocodage";
import { dateCreationValide } from "../dates";

/** Les trois départements concernés, et le jeu de données data.gouv.fr de chacun. */
export const DEPARTEMENTS_AMALIA: Record<string, { nom: string; dataset: string }> = {
  "57": { nom: "Moselle", dataset: "associations-de-droit-local-alsace-moselle-pour-le-departement-de-la-moselle-57" },
  "67": { nom: "Bas-Rhin", dataset: "associations-de-droit-local-alsace-moselle-pour-le-departement-du-bas-rhin-67" },
  "68": { nom: "Haut-Rhin", dataset: "associations-de-droit-local-alsace-moselle-pour-le-departement-du-haut-rhin-68" },
};

/** Forme d'un numéro AMALIA : A + année + code du tribunal + numéro d'ordre (ex. A2011SCM000056). */
export const NUMERO_AMALIA = /^A\d{4}[A-Z]{3}\d{6}$/;

export type GeocodeMode = "bulk" | "single" | "none";

export interface ImportAmaliaOptions {
  /** CSV du jeu de données (séparateur « ; », UTF-8 avec BOM, champs sur plusieurs lignes). */
  file: string;
  /** Département attendu (57, 67 ou 68) : les lignes d'un autre département sont ignorées. */
  departement: string;
  limit?: number;
  geocode?: GeocodeMode;
  batchSize?: number;
  dryRun?: boolean;
  /** Après l'import, dépublier les fiches AMALIA du département absentes (ou plus inscrites) du fichier. */
  depublierAbsentes?: boolean;
}

export interface ImportAmaliaReport {
  read: number;
  /** Lignes écartées : association dissoute, radiée, non conforme, ou hors département. */
  skipped: number;
  geocoded: number;
  upserted: number;
  /** Fiches déjà en base (import précédent) qui ne sont plus inscrites : dépubliées. */
  depubliees: number;
  /** Fiches AMALIA publiées du département AVANT l'import (base de comparaison du garde-fou). */
  publieesAvant: number;
  /**
   * Raison pour laquelle la dépublication n'a PAS été faite alors qu'elle était demandée
   * (fichier anormalement court) ; absent quand tout s'est passé normalement.
   */
  depublicationSautee?: string;
}

/**
 * Garde-fou de la dépublication : si le fichier compte moins de 90 % des fiches déjà publiées du
 * département, on suppose un fichier tronqué ou incomplet (incident de publication) plutôt que des
 * milliers de dissolutions d'un coup, et on ne dépublie rien. L'import lancé chaque mois par le
 * cron n'a personne pour le surveiller : mieux vaut garder des fiches un mois de trop que vider
 * la carte d'un département sur un fichier abîmé.
 */
export const SEUIL_DEPUBLICATION = 0.9;

/** Association mappée, prête à être géocodée puis insérée. */
interface MappedRow extends LigneAGeocoder {
  amaliaId: string;
  name: string;
  category: string;
  description: string | null;
  website: string | null;
  email: string | null;
  department: string;
  region: string | null;
  tags: string[];
  meta: Record<string, unknown>;
  lng: number | null;
  lat: number | null;
}

/** Valeur nettoyée d'une colonne (chaîne vide si absente). */
function val(row: Record<string, string>, key: string): string {
  return (row[key] ?? "").trim();
}

/**
 * Les colonnes DOMAINES et THEMES sont écrites « [SPORTS, LOISIRS-NATURE] » : on en fait une liste.
 * Les libellés sont gardés tels quels (ils servent à la recherche et à la catégorie).
 */
export function listeEntreCrochets(texte: string): string[] {
  return texte
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Année d'une date ISO « AAAA-MM-JJ », ou null. */
function annee(date: string): number | null {
  const m = date.match(/^(\d{4})-\d{2}-\d{2}/);
  return m ? Number(m[1]) : null;
}

/** Site web : on complète le « https:// » souvent oublié dans le registre (« www.exemple.fr »). */
function siteWeb(texte: string): string | null {
  if (!texte) return null;
  if (/^https?:\/\//i.test(texte)) return texte;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(texte)) return `https://${texte}`;
  return null;
}

/**
 * Importe le CSV d'un département du registre d'Alsace-Moselle dans la base.
 *
 * - ne garde que les associations à l'état INSCRITE ;
 * - classe en catégorie « confetti » d'après le nom, l'objet, les domaines et les thèmes ;
 * - géocode (en masse via la BAN, ou unitaire, ou pas du tout) ;
 * - upsert par rna_id = numéro AMALIA (idempotent), par lots pour borner la mémoire ;
 * - puis dépublie les fiches AMALIA du département qui ne sont plus inscrites.
 */
export async function importAmalia(opts: ImportAmaliaOptions): Promise<ImportAmaliaReport> {
  if (!DEPARTEMENTS_AMALIA[opts.departement]) {
    throw new Error(`Département ${opts.departement} inconnu : le registre AMALIA couvre 57, 67 et 68.`);
  }
  const env = getEnv();
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const report: ImportAmaliaReport = { read: 0, skipped: 0, geocoded: 0, upserted: 0, depubliees: 0, publieesAvant: 0 };
  // Compté AVANT l'import : l'upsert republie les fiches du fichier, le chiffre d'après ne dirait rien.
  const avant = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM associations WHERE source = 'amalia' AND department = $1 AND status = 'published'`,
    [opts.departement],
  );
  report.publieesAvant = Number(avant.rows[0]?.n ?? 0);
  const mode: GeocodeMode = opts.geocode ?? "bulk";
  const batchSize = opts.batchSize ?? 2000;
  let seq = 0;
  /** Tous les numéros AMALIA inscrits vus dans le fichier : sert à dépublier les autres. */
  const inscrites: string[] = [];

  // « flush » traite un lot : géocodage des lignes sans coordonnées, puis enregistrement en base.
  const flush = async (batch: MappedRow[]): Promise<void> => {
    if (batch.length === 0) return;

    const need = batch.filter((r) => r.lng === null && r.address && r.postalCode);
    if (mode === "bulk" && need.length > 0) {
      const geo = await geocodeBatch(env.BAN_GEOCODER_URL, need);
      for (const r of need) {
        const p = geo.get(r.seq);
        if (p) {
          r.lng = p.lng;
          r.lat = p.lat;
          report.geocoded++;
        }
      }
    } else if (mode === "single") {
      for (const r of need) {
        const p = await geocodeOne(env.BAN_GEOCODER_URL, `${r.address} ${r.city ?? ""}`.trim(), r.postalCode ?? "");
        if (p) {
          r.lng = p.lng;
          r.lat = p.lat;
          report.geocoded++;
        }
      }
    }

    if (opts.dryRun) return;

    for (const r of batch) {
      const hasGeo = r.lng !== null && r.lat !== null;
      const params: unknown[] = [
        r.amaliaId, r.name, r.category, r.description, r.website, r.email,
        r.address, r.postalCode, r.city, r.department, r.region, r.tags, JSON.stringify(r.meta),
      ];
      if (hasGeo) params.push(r.lng, r.lat);
      const location = hasGeo ? "ST_SetSRID(ST_MakePoint($14,$15),4326)" : "NULL";

      // Une fiche dépubliée par un import précédent (association radiée puis réinscrite) est
      // republiée. Une fiche « retiree » (retrait demandé par l'association) n'est jamais touchée.
      await pool.query(
        `INSERT INTO associations
          (rna_id, name, category_id, description, website, email, address,
           postal_code, city, department, region, tags, meta, status, source, location)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::text[],$13::jsonb,'published','amalia',${location})
         ON CONFLICT (rna_id) DO UPDATE SET
           name = EXCLUDED.name, category_id = EXCLUDED.category_id,
           description = EXCLUDED.description,
           website = COALESCE(EXCLUDED.website, associations.website),
           email = COALESCE(EXCLUDED.email, associations.email),
           address = EXCLUDED.address, postal_code = EXCLUDED.postal_code, city = EXCLUDED.city,
           department = EXCLUDED.department, region = EXCLUDED.region,
           tags = EXCLUDED.tags,
           meta = COALESCE(associations.meta, '{}'::jsonb) || EXCLUDED.meta,
           status = 'published',
           location = COALESCE(EXCLUDED.location, associations.location),
           updated_at = now()
         WHERE associations.status <> 'retiree'`,
        params,
      );
      report.upserted++;
    }
  };

  const parser = fs.createReadStream(opts.file).pipe(
    parse({
      columns: true,
      delimiter: ";",
      encoding: "utf8",
      bom: true,
      relax_quotes: true,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
    }),
  );

  let batch: MappedRow[] = [];
  for await (const row of parser as AsyncIterable<Record<string, string>>) {
    if (opts.limit && report.read >= opts.limit) break;
    report.read++;

    const amaliaId = val(row, "NUMERO_AMALIA");
    const name = val(row, "DENOMINATION").replace(/^"+|"+$/g, "").trim();
    const etat = val(row, "ETAT_ASSOCIATION");
    const postalCode = val(row, "CODE_POSTAL");
    const dept = departmentFromPostalCode(postalCode);
    if (!NUMERO_AMALIA.test(amaliaId) || !name || etat !== "INSCRITE" || dept !== opts.departement) {
      report.skipped++;
      continue;
    }
    inscrites.push(amaliaId);

    const objet = val(row, "OBJET");
    const domaines = listeEntreCrochets(val(row, "DOMAINES"));
    const themes = listeEntreCrochets(val(row, "THEMES"));
    const dateStatuts = val(row, "DATE_STATUTS_INITIAUX") || val(row, "DATE_INSCRIPTION");
    const founded = annee(dateStatuts);
    const dateCreation = dateCreationValide(val(row, "DATE_STATUTS_INITIAUX")) ?? dateCreationValide(val(row, "DATE_INSCRIPTION"));
    const siret = val(row, "SIREN - SIRET").replace(/\D/g, "");
    const numeroRna = val(row, "NUMERO_RNA");

    batch.push({
      seq: seq++,
      amaliaId,
      name,
      // Les thèmes du registre (« Chorale », « Football », « Carnaval »…) aident beaucoup la catégorie.
      category: classify(name, `${objet} ${domaines.join(" ")} ${themes.join(" ")}`),
      description: objet || null,
      website: siteWeb(val(row, "SITE_WEB")),
      email: val(row, "COURRIEL") || null,
      address: val(row, "ADRESSE_POSTALE") || null,
      postalCode: postalCode || null,
      city: val(row, "COMMUNE") || null,
      department: dept,
      region: regionFromDepartment(dept),
      // Les thèmes sont cherchables (Meili indexe tags) ; le premier tag dit d'où vient la fiche.
      tags: ["Droit local Alsace-Moselle", ...themes],
      meta: {
        registre: "alsace-moselle",
        numeroAmalia: amaliaId,
        tribunal: val(row, "TRIBUNAL") || null,
        dateInscription: val(row, "DATE_INSCRIPTION") || null,
        domaines,
        themes,
        ...(founded ? { founded } : {}),
        // Date complète « AAAA-MM-JJ » (statuts initiaux, sinon inscription) : filtre « récemment créées ».
        ...(dateCreation ? { dateCreation } : {}),
        ...(siret.length === 14 ? { siret } : {}),
        ...(/^W\d{9}$/.test(numeroRna) ? { numeroRna } : {}),
      },
      lng: null,
      lat: null,
    });

    if (batch.length >= batchSize) {
      await flush(batch);
      batch = [];
    }
  }
  await flush(batch);

  // Associations du département importées une autre fois et qui ne sont plus inscrites (dissoutes,
  // radiées, disparues du fichier) : dépubliées, jamais supprimées (une radiation peut être levée).
  const seuil = Math.ceil(report.publieesAvant * SEUIL_DEPUBLICATION);
  if (!opts.dryRun && opts.depublierAbsentes && !opts.limit && inscrites.length > 0 && inscrites.length < seuil) {
    report.depublicationSautee =
      `fichier anormalement court : ${inscrites.length} inscrites pour ${report.publieesAvant} fiches publiées ` +
      `(seuil ${Math.round(SEUIL_DEPUBLICATION * 100)} %) ; aucune fiche dépubliée, vérifier le fichier de l'EPELFI`;
  } else if (!opts.dryRun && opts.depublierAbsentes && !opts.limit && inscrites.length > 0) {
    const res = await pool.query(
      `UPDATE associations SET status = 'pending', updated_at = now()
        WHERE source = 'amalia' AND department = $1 AND status = 'published'
          AND NOT (rna_id = ANY($2::text[]))`,
      [opts.departement, inscrites],
    );
    report.depubliees = res.rowCount ?? 0;
  }

  await pool.end();
  return report;
}
