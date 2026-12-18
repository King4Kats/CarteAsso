/**
 * Cœur de l'import RNA (répertoire national des associations).
 * Lit un fichier CSV d'associations, nettoie chaque ligne, devine sa catégorie,
 * trouve ses coordonnées GPS (géocodage via la Base Adresse Nationale),
 * puis enregistre tout en base PostgreSQL (table "associations").
 * L'enregistrement est "idempotent" : relancer l'import ne crée pas de doublons
 * (chaque association est repérée par son rna_id).
 */
import { pointValide } from "./coordonnees";
import { geocodeBatch, geocodeOne } from "../geocodage";
import { dateCreationValide, dateDeclarationValide } from "../dates";
import * as fs from "node:fs";
import * as zlib from "node:zlib";
import { parse } from "csv-parse";
import { Pool } from "pg";
import { getEnv } from "../../config/env";
import {
  departmentFromPostalCode,
  isCovered,
  regionFromDepartment,
} from "../../geo/regions";
import { classify } from "./classifier";

export type GeocodeMode = "bulk" | "single" | "none";

export interface ImportOptions {
  file: string;
  limit?: number;
  geocode?: GeocodeMode;
  /** Ne garder que les départements couverts (Bretagne/PdL/Normandie). */
  coveredOnly?: boolean;
  status?: "published" | "pending";
  /** Encodage du fichier RNA ("utf8" pour l'agrégé data.gouv, "latin1" pour les dumps). */
  encoding?: BufferEncoding;
  /** Taille des lots (géocodage en masse + upsert). */
  batchSize?: number;
  dryRun?: boolean;
}

export interface ImportReport {
  read: number;
  skipped: number;
  geocoded: number;
  upserted: number;
}

/** Association mappée, prête à être géocodée puis insérée. */
export interface MappedRow {
  seq: number;
  rnaId: string;
  name: string;
  category: string;
  description: string | null;
  website: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  department: string | null;
  region: string | null;
  tags: string[];
  /** Date de création « AAAA-MM-JJ » (colonne date_creat), rangée dans meta.dateCreation. */
  dateCreation: string | null;
  /** Date de dernière déclaration (colonne date_decla), rangée dans meta.dateDeclaration. */
  dateDeclaration: string | null;
  lng: number | null;
  lat: number | null;
}

/** Dates du registre à ranger dans meta (seulement celles qui sont connues). */
export function metaDates(r: Pick<MappedRow, "dateCreation" | "dateDeclaration">): Record<string, string> {
  return {
    ...(r.dateCreation ? { dateCreation: r.dateCreation } : {}),
    ...(r.dateDeclaration ? { dateDeclaration: r.dateDeclaration } : {}),
  };
}

/** Récupère la 1re valeur non vide parmi plusieurs noms de colonnes possibles. */
export function pick(row: Record<string, string>, ...keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v && v.trim()) return v.trim();
  }
  return "";
}

/** Recompose une adresse lisible "numéro type-de-voie nom-de-voie" à partir des colonnes du CSV. */
export function buildAddress(row: Record<string, string>): string {
  return [
    pick(row, "adrs_numvoie"),
    pick(row, "adrs_typevoie"),
    pick(row, "adrs_libvoie", "adrs_voie"),
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
}

/**
 * Une association est dissoute si une date de dissolution réelle est renseignée.
 * Le RNA utilise la sentinelle `0001-01-01` (année 1) pour "non dissoute".
 */
export function isDissolved(row: Record<string, string>): boolean {
  const m = pick(row, "date_disso").match(/^(\d{4})-\d{2}-\d{2}/);
  return !!m && Number(m[1]) > 1900;
}


/**
 * Transforme une ligne du fichier RNA en fiche CarteAsso (format interne), ou dit pourquoi on
 * l'écarte : « dissoute » (date de dissolution renseignée) ou null (pas d'identifiant, pas de nom,
 * ou hors périmètre avec coveredOnly). Partagée par l'import complet (importRna) et par la mise à
 * jour mensuelle (./mise-a-jour.ts), pour que les deux lisent le fichier exactement de la même façon.
 */
export function mapperLigneRna(
  row: Record<string, string>, seq: number, coveredOnly = false,
): MappedRow | "dissoute" | null {
  const rnaId = pick(row, "id", "id_association", "rna");
  const name = pick(row, "titre", "titre_court", "nom");
  if (!rnaId || !name) return null;
  if (isDissolved(row)) return "dissoute";

  // On déduit le département du code postal ; avec coveredOnly on ignore les zones hors périmètre.
  const postalCode = pick(row, "adrs_codepostal", "code_postal", "cp");
  const dept = departmentFromPostalCode(postalCode);
  if (coveredOnly && !isCovered(dept)) return null;

  const objet = pick(row, "objet", "objet_social1");
  // Coordonnées : colonnes lat/lng si présentes (échantillon hors-ligne), sinon géocodage.
  const inline = pointValide(pick(row, "lat", "latitude"), pick(row, "lng", "longitude"));

  return {
    seq,
    rnaId,
    name,
    category: classify(name, objet),
    description: objet || null,
    website: pick(row, "siteweb", "site_web", "site") || null,
    phone: pick(row, "telephone", "tel") || null,
    email: pick(row, "email", "courriel") || null,
    address: buildAddress(row) || pick(row, "adresse") || null,
    postalCode: postalCode || null,
    city: pick(row, "adrs_libcommune", "commune", "ville") || null,
    department: dept,
    region: regionFromDepartment(dept),
    tags: [pick(row, "nature"), pick(row, "groupement")].filter(Boolean),
    dateCreation: dateCreationValide(pick(row, "date_creat")),
    dateDeclaration: dateDeclarationValide(pick(row, "date_decla")),
    lng: inline ? inline.lng : null,
    lat: inline ? inline.lat : null,
  };
}

/**
 * Ouvre le fichier RNA (CSV « ; », compressé en .gz ou non) et renvoie un flux de lignes, chaque
 * ligne étant un objet { nom de colonne: valeur }. Partagé avec la mise à jour mensuelle.
 */
export function ouvrirFichierRna(file: string, encoding: BufferEncoding = "utf8"): AsyncIterable<Record<string, string>> {
  const fileStream = fs.createReadStream(file);
  const input = file.endsWith(".gz") ? fileStream.pipe(zlib.createGunzip()) : fileStream;
  const parser = input.pipe(
    parse({
      columns: true,
      delimiter: ";",
      encoding,
      relax_quotes: true,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
      bom: true,
    }),
  );
  return parser as AsyncIterable<Record<string, string>>;
}

/**
 * Importe un fichier RNA (CSV waldec, séparateur ';') dans la base.
 *
 * - mappe titre→nom, objet→description, construit l'adresse ;
 * - écarte les associations dissoutes ;
 * - classe en catégorie "confetti" par mots-clés ;
 * - géocode (en masse via la BAN, ou unitaire, ou pas du tout) ;
 * - upsert par `rna_id` (idempotent), par lots pour borner la mémoire.
 */
export async function importRna(opts: ImportOptions): Promise<ImportReport> {
  // On ouvre une connexion à la base PostgreSQL et on prépare le compteur de bilan.
  const env = getEnv();
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const report: ImportReport = { read: 0, skipped: 0, geocoded: 0, upserted: 0 };
  const status = opts.status ?? "published";
  const mode: GeocodeMode = opts.geocode ?? "bulk";
  const encoding = opts.encoding ?? "utf8";
  const batchSize = opts.batchSize ?? 2000;
  let seq = 0;

  // "flush" traite un lot d'associations : il les géocode (si besoin) puis les enregistre en base.
  // On travaille par lots pour ne pas charger tout le fichier en mémoire d'un coup.
  const flush = async (batch: MappedRow[]): Promise<void> => {
    if (batch.length === 0) return;

    // Géocodage des lignes sans coordonnées (le RNA n'en fournit pas).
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

    // Mode "dry-run" : simulation, on s'arrête avant d'écrire quoi que ce soit en base.
    if (opts.dryRun) return;

    // Pour chaque association du lot, on l'insère (ou on la met à jour si son rna_id existe déjà).
    for (const r of batch) {
      const hasGeo = r.lng !== null && r.lat !== null;
      const params: unknown[] = [
        r.rnaId, r.name, r.category, r.description, r.website, r.phone, r.email,
        r.address, r.postalCode, r.city, r.department, r.region, r.tags, status,
        JSON.stringify(metaDates(r)),
      ];
      if (hasGeo) params.push(r.lng, r.lat);
      // Si on a des coordonnées, on construit un point géographique PostGIS (4326 = système GPS classique).
      const location = hasGeo ? "ST_SetSRID(ST_MakePoint($16,$17),4326)" : "NULL";

      await pool.query(
        `INSERT INTO associations
          (rna_id, name, category_id, description, website, phone, email, address,
           postal_code, city, department, region, tags, status, meta, source, location)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::text[],$14,$15::jsonb,'rna',${location})
         ON CONFLICT (rna_id) DO UPDATE SET
           name = EXCLUDED.name, category_id = EXCLUDED.category_id,
           description = EXCLUDED.description, website = EXCLUDED.website,
           phone = EXCLUDED.phone, email = EXCLUDED.email, address = EXCLUDED.address,
           postal_code = EXCLUDED.postal_code, city = EXCLUDED.city,
           department = EXCLUDED.department, region = EXCLUDED.region,
           tags = EXCLUDED.tags, location = COALESCE(EXCLUDED.location, associations.location),
           meta = COALESCE(associations.meta, '{}'::jsonb) || EXCLUDED.meta,
           updated_at = now()
         -- Fiche retirée à la demande de l'association : on ne garde que son rna_id
         -- (pierre tombale) et l'import ne doit jamais la remplir ni la republier.
         WHERE associations.status <> 'retiree'`,
        params,
      );
      report.upserted++;
    }
  };

  // Lit le CSV (ou .csv.gz) ; csv-parse décode les octets selon `encoding`.
  const parser = ouvrirFichierRna(opts.file, encoding);

  // Boucle principale : on lit le CSV ligne par ligne (chaque ligne = une association brute).
  let batch: MappedRow[] = [];
  for await (const row of parser) {
    if (opts.limit && report.read >= opts.limit) break;
    report.read++;

    const mapped = mapperLigneRna(row, seq, opts.coveredOnly ?? false);
    if (!mapped || mapped === "dissoute") {
      report.skipped++;
      continue;
    }
    seq++;
    batch.push(mapped);

    // Dès que le lot est plein, on le traite puis on repart sur un lot vide.
    if (batch.length >= batchSize) {
      await flush(batch);
      batch = [];
    }
  }
  await flush(batch); // dernier lot (souvent incomplet) à ne pas oublier.

  await pool.end();
  return report;
}
