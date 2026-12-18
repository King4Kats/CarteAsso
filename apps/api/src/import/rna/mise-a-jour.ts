/**
 * Mise à jour MENSUELLE du RNA (pnpm import:rna -- --file … --mise-a-jour).
 *
 * L'import complet (importRna) a été pensé pour remplir une base vide : il réécrit tout, site web,
 * catégorie et étiquettes compris, et géocode les deux millions de lignes. Relancé chaque mois sur
 * une base vivante, il effacerait le travail fait depuis : sites trouvés ou retirés par le pipeline
 * (fb_promote, reap_dead, purge_directories écrivent la colonne website), catégories corrigées à la
 * main, positions déjà calculées. La mise à jour, elle, ne touche que ce que le RNA sait mieux que
 * nous, et seulement quand ça a changé :
 *
 *  - association NOUVELLE (rna_id inconnu) : insérée, publiée, géocodée — comme l'import complet ;
 *  - association CONNUE (source 'rna', pas retirée) dont le nom, l'objet ou l'adresse ont changé :
 *    nom, objet, adresse, code postal, commune, département, région mis à jour ; position recalculée
 *    SEULEMENT si l'adresse a changé (NULL si la BAN ne la trouve pas : reposer:commune la place
 *    ensuite au centre de sa commune) ; téléphone et courriel remplis s'ils étaient vides ;
 *    site web, catégorie, étiquettes, social et meta JAMAIS touchés ;
 *  - date de création (meta.dateCreation, « AAAA-MM-JJ ») : écrite si elle manque ou diffère, par un
 *    UPDATE groupé qui ne touche QUE cette clé de meta et pas updated_at (ce n'est pas un changement
 *    visible dans la recherche). Le premier passage sert donc aussi de rattrapage des dates ;
 *  - date de dernière déclaration (meta.dateDeclaration, depuis le 18/12/2026) : même traitement,
 *    dans le même UPDATE groupé. Elle trie les listes des pages communes ;
 *  - association connue et publiée, DISSOUTE depuis (date de dissolution dans le fichier) :
 *    dépubliée (status 'pending'), jamais supprimée ;
 *  - rien d'autre : une ligne identique ne déclenche aucune écriture (updated_at inchangé), ce qui
 *    permet ensuite `search:reindex -- --depuis <date>` de ne renvoyer à Meilisearch que les
 *    fiches réellement modifiées.
 *
 * Garde-fou : si les dissolutions à appliquer dépassent 2 % des fiches RNA publiées (fichier abîmé,
 * colonne décalée…), aucune n'est appliquée et le bilan le dit. Un mois normal en compte bien moins.
 */
import { Pool } from "pg";
import { getEnv } from "../../config/env";
import { geocodeBatch } from "../geocodage";
import { mapperLigneRna, metaDates, ouvrirFichierRna, type MappedRow } from "./importer";

export interface MiseAJourRnaOptions {
  file: string;
  encoding?: BufferEncoding;
  batchSize?: number;
  dryRun?: boolean;
  /** Pause entre deux lots (ms), pour ne pas saturer la base pendant un gros rattrapage. */
  pauseMs?: number;
}

export interface MiseAJourRnaReport {
  lues: number;
  /** Lignes sans identifiant ou sans nom. */
  ecartees: number;
  nouvelles: number;
  modifiees: number;
  /** Dont l'adresse a changé (position recalculée). */
  demenagees: number;
  geocodees: number;
  dissoutes: number;
  /** Fiches existantes dont la date de création a été ajoutée ou corrigée (meta.dateCreation). */
  datesCreation: number;
  /** Fiches existantes dont la date de dernière déclaration a été ajoutée ou corrigée. */
  datesDeclaration: number;
  /** Raison pour laquelle les dissolutions n'ont pas été appliquées (garde-fou). */
  dissolutionsSautees?: string;
}

/** Part maximale de fiches RNA publiées qu'une mise à jour peut dépublier d'un coup. */
export const SEUIL_DISSOLUTIONS = 0.02;

/** Fiche déjà en base, telle que la mise à jour la compare au fichier. */
interface Existante {
  id: string;
  rna_id: string;
  source: string;
  status: string;
  name: string;
  description: string | null;
  address: string | null;
  postal_code: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  date_creation: string | null;
  date_declaration: string | null;
}

/** Comparaison tolérante : casse, espaces multiples et vides ne comptent pas comme un changement. */
function norm(v: string | null | undefined): string {
  return (v ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

export async function mettreAJourRna(opts: MiseAJourRnaOptions): Promise<MiseAJourRnaReport> {
  const env = getEnv();
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const report: MiseAJourRnaReport = {
    lues: 0, ecartees: 0, nouvelles: 0, modifiees: 0, demenagees: 0, geocodees: 0, dissoutes: 0,
    datesCreation: 0, datesDeclaration: 0,
  };
  const batchSize = opts.batchSize ?? 2000;
  let seq = 0;
  /** Fiches publiées en base que le fichier dit dissoutes : appliqué à la fin, après le garde-fou. */
  const aDissoudre: string[] = [];

  /** Géocode en masse les lignes données (adresse + code postal requis) ; remplit lng/lat. */
  const geocoder = async (lignes: MappedRow[]): Promise<void> => {
    const need = lignes.filter((r) => r.lng === null && r.address && r.postalCode);
    if (need.length === 0) return;
    const geo = await geocodeBatch(env.BAN_GEOCODER_URL, need);
    for (const r of need) {
      const p = geo.get(r.seq);
      if (p) {
        r.lng = p.lng;
        r.lat = p.lat;
        report.geocodees++;
      }
    }
  };

  const traiterLot = async (lot: MappedRow[]): Promise<void> => {
    if (lot.length === 0) return;
    const { rows } = await pool.query<Existante>(
      `SELECT id, rna_id, source, status, name, description, address, postal_code, city, phone, email,
              meta->>'dateCreation' AS date_creation, meta->>'dateDeclaration' AS date_declaration
         FROM associations WHERE rna_id = ANY($1::text[])`,
      [lot.map((r) => r.rnaId)],
    );
    const enBase = new Map(rows.map((r) => [r.rna_id, r]));

    const nouvelles: MappedRow[] = [];
    const modifiees: { r: MappedRow; e: Existante; demenage: boolean }[] = [];
    const dates: { id: string; creation: string | null; declaration: string | null }[] = [];
    for (const r of lot) {
      const e = enBase.get(r.rnaId);
      if (!e) {
        nouvelles.push(r);
        continue;
      }
      // Fiche saisie à la main ou retirée à la demande de l'association : on n'y touche pas.
      if (e.source !== "rna" || e.status === "retiree") continue;
      const creation = r.dateCreation && r.dateCreation !== e.date_creation ? r.dateCreation : null;
      const declaration = r.dateDeclaration && r.dateDeclaration !== e.date_declaration ? r.dateDeclaration : null;
      if (creation || declaration) dates.push({ id: e.id, creation, declaration });
      const demenage =
        norm(r.address) !== norm(e.address) || norm(r.postalCode) !== norm(e.postal_code) || norm(r.city) !== norm(e.city);
      const change =
        demenage || norm(r.name) !== norm(e.name) || norm(r.description) !== norm(e.description) ||
        (!e.phone && !!r.phone) || (!e.email && !!r.email);
      if (change) modifiees.push({ r, e, demenage });
    }

    await geocoder([...nouvelles, ...modifiees.filter((m) => m.demenage).map((m) => m.r)]);
    report.nouvelles += nouvelles.length;
    report.modifiees += modifiees.length;
    report.demenagees += modifiees.filter((m) => m.demenage).length;
    report.datesCreation += dates.filter((d) => d.creation).length;
    report.datesDeclaration += dates.filter((d) => d.declaration).length;
    if (opts.dryRun) return;

    for (const r of nouvelles) {
      const hasGeo = r.lng !== null && r.lat !== null;
      const params: unknown[] = [
        r.rnaId, r.name, r.category, r.description, r.website, r.phone, r.email,
        r.address, r.postalCode, r.city, r.department, r.region, r.tags,
        JSON.stringify(metaDates(r)),
      ];
      if (hasGeo) params.push(r.lng, r.lat);
      const location = hasGeo ? "ST_SetSRID(ST_MakePoint($15,$16),4326)" : "NULL";
      await pool.query(
        `INSERT INTO associations
          (rna_id, name, category_id, description, website, phone, email, address,
           postal_code, city, department, region, tags, meta, status, source, location)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::text[],$14::jsonb,'published','rna',${location})
         ON CONFLICT (rna_id) DO NOTHING`,
        params,
      );
    }

    for (const { r, e, demenage } of modifiees) {
      const hasGeo = r.lng !== null && r.lat !== null;
      // Adresse changée : nouvelle position, ou NULL (reposer:commune la mettra au centre de la
      // commune) plutôt que de laisser le point à l'ancienne adresse. Adresse identique : on garde.
      const location = !demenage
        ? "location"
        : hasGeo ? `ST_SetSRID(ST_MakePoint(${Number(r.lng)},${Number(r.lat)}),4326)` : "NULL";
      await pool.query(
        `UPDATE associations SET
           name = $2, description = $3, address = $4, postal_code = $5, city = $6,
           department = $7, region = $8,
           phone = COALESCE(NULLIF(phone, ''), $9), email = COALESCE(NULLIF(email, ''), $10),
           location = ${location}, updated_at = now()
         WHERE id = $1::uuid AND status <> 'retiree'`,
        [e.id, r.name, r.description, r.address, r.postalCode, r.city, r.department, r.region, r.phone, r.email],
      );
    }

    // Dates (création, dernière déclaration) : un seul UPDATE pour tout le lot, sans toucher
    // updated_at. jsonb_strip_nulls : une date inchangée (null ici) n'efface pas celle en base.
    if (dates.length > 0) {
      await pool.query(
        `UPDATE associations a
            SET meta = COALESCE(a.meta, '{}'::jsonb)
                       || jsonb_strip_nulls(jsonb_build_object('dateCreation', v.c, 'dateDeclaration', v.d))
           FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, c, d)
          WHERE a.id = v.id AND a.status <> 'retiree'`,
        [dates.map((d) => d.id), dates.map((d) => d.creation), dates.map((d) => d.declaration)],
      );
    }
    if (opts.pauseMs) await new Promise((ok) => setTimeout(ok, opts.pauseMs));
  };

  /** Lot de numéros RNA dissous : on ne garde que ceux encore publiés chez nous. */
  const noterDissoutes = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    const { rows } = await pool.query<{ rna_id: string }>(
      `SELECT rna_id FROM associations
        WHERE rna_id = ANY($1::text[]) AND source = 'rna' AND status = 'published'`,
      [ids],
    );
    for (const r of rows) aDissoudre.push(r.rna_id);
  };

  let lot: MappedRow[] = [];
  let dissous: string[] = [];
  for await (const row of ouvrirFichierRna(opts.file, opts.encoding ?? "utf8")) {
    report.lues++;
    const m = mapperLigneRna(row, seq);
    if (m === null) {
      report.ecartees++;
      continue;
    }
    if (m === "dissoute") {
      const id = (row.id || row.id_association || row.rna || "").trim();
      if (id) dissous.push(id);
      if (dissous.length >= batchSize) {
        await noterDissoutes(dissous);
        dissous = [];
      }
      continue;
    }
    seq++;
    lot.push(m);
    if (lot.length >= batchSize) {
      await traiterLot(lot);
      lot = [];
    }
  }
  await traiterLot(lot);
  await noterDissoutes(dissous);

  // Garde-fou des dissolutions, puis dépublication par paquets.
  const { rows: tot } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM associations WHERE source = 'rna' AND status = 'published'`,
  );
  const publiees = Number(tot[0]?.n ?? 0);
  if (aDissoudre.length > Math.max(100, publiees * SEUIL_DISSOLUTIONS)) {
    report.dissolutionsSautees =
      `${aDissoudre.length} dissolutions pour ${publiees} fiches RNA publiées (plus de ` +
      `${Math.round(SEUIL_DISSOLUTIONS * 100)} %) : aucune appliquée, vérifier le fichier du RNA`;
  } else if (!opts.dryRun) {
    for (let i = 0; i < aDissoudre.length; i += 5000) {
      const res = await pool.query(
        `UPDATE associations SET status = 'pending', updated_at = now()
          WHERE rna_id = ANY($1::text[]) AND source = 'rna' AND status = 'published'`,
        [aDissoudre.slice(i, i + 5000)],
      );
      report.dissoutes += res.rowCount ?? 0;
    }
  } else {
    report.dissoutes = aDissoudre.length;
  }

  await pool.end();
  return report;
}
