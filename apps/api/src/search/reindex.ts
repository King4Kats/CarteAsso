/**
 * Script à lancer "à la main" (en ligne de commande) pour (re)remplir le moteur
 * de recherche Meilisearch avec toutes les associations publiées.
 * Il lit la base PostgreSQL, vide l'index, puis renvoie tout dedans.
 * Utile au premier démarrage ou pour repartir d'un index propre.
 */
import { MeiliSearch } from "meilisearch";
import { Pool } from "pg";
import { getEnv } from "../config/env";
import { CAT_LABEL, SEARCH_SYNONYMS, type AssociationDoc } from "./search.service";

/** Réindexe toutes les associations publiées dans Meilisearch. */
async function main(): Promise<void> {
  // getEnv() lit les variables d'environnement (URL de la base, adresse de Meili, clé secrète).
  // Pool = un groupe de connexions réutilisables vers PostgreSQL.
  const env = getEnv();
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const client = new MeiliSearch({ host: env.MEILI_HOST, apiKey: env.MEILI_MASTER_KEY });

  // Crée l'index "associations" (= la "table" du moteur de recherche). Le .catch()
  // ignore l'erreur s'il existe déjà : on veut juste s'assurer qu'il est là.
  await client.createIndex("associations", { primaryKey: "id" }).catch(() => undefined);
  const index = client.index<AssociationDoc>("associations");
  // Réglages de l'index : quels champs sont cherchables, filtrables, triables, et les synonymes.
  await index.updateSettings({
    searchableAttributes: ["name", "city", "categoryLabel", "tags", "description"],
    filterableAttributes: ["categoryId", "department"],
    sortableAttributes: ["name"],
    synonyms: SEARCH_SYNONYMS,
  });

  // `--department 67` : réindexation PARTIELLE d'un seul département (après un import du
  // registre d'Alsace-Moselle, par exemple) : on n'efface pas l'index, on remplace les fiches
  // publiées du département et on retire celles qui ne le sont plus. Sans option : tout.
  const argDept = process.argv.indexOf("--department");
  const department = argDept >= 0 ? process.argv[argDept + 1] : null;
  // `--depuis 2027-01-05T04:30:00Z` : réindexation PARTIELLE des seules fiches modifiées depuis cette
  // date (updated_at), après la mise à jour mensuelle du RNA : quelques milliers de fiches au lieu
  // de deux millions. Les fiches dépubliées depuis sont retirées de l'index.
  const argDepuis = process.argv.indexOf("--depuis");
  const depuis = argDepuis >= 0 ? process.argv[argDepuis + 1] : null;
  if (depuis && Number.isNaN(Date.parse(depuis))) throw new Error(`--depuis : date illisible « ${depuis} »`);
  if (department || depuis) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM associations
        WHERE status <> 'published'
          AND ($1::text IS NULL OR department = $1)
          AND ($2::timestamptz IS NULL OR updated_at >= $2)`,
      [department, depuis],
    );
    for (let i = 0; i < rows.length; i += 10000) {
      await index.deleteDocuments(rows.slice(i, i + 10000).map((r) => r.id));
    }
    if (rows.length > 0) console.log(`🧹 ${rows.length} fiches non publiées retirées de l'index`);
  } else {
    // Purge l'index pour ne pas garder de documents supprimés (Meili ne fait pas
    // de diff : on repart propre). Les tâches Meili sont traitées dans l'ordre.
    await index.deleteAllDocuments();
  }

  // Lecture + envoi PAR LOTS (curseur sur id) : indispensable à l'échelle nationale
  // (~2 M fiches) — charger tout en mémoire d'un coup fait planter le process (OOM).
  const BATCH = 20000;
  let cursor = "00000000-0000-0000-0000-000000000000";
  let total = 0;
  for (;;) {
    const { rows } = await pool.query<Omit<AssociationDoc, "categoryLabel"> & { id: string }>(
      `SELECT id, name, category_id AS "categoryId", description, city, department, tags
         FROM associations
        WHERE status = 'published' AND id > $1::uuid
          AND ($2::text IS NULL OR department = $2)
          AND ($3::timestamptz IS NULL OR updated_at >= $3)
        ORDER BY id
        LIMIT ${BATCH}`,
      [cursor, department, depuis],
    );
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    const docs: AssociationDoc[] = rows.map((r) => ({
      ...r,
      categoryLabel: CAT_LABEL[r.categoryId] ?? "",
    }));
    const task = await index.addDocuments(docs);
    total += docs.length;
    console.log(`▶️  ${total} indexés (lot ${docs.length}, task #${task.taskUid})`);
  }

  await pool.end();
  const portee = department ? `du ${department} ` : depuis ? `des fiches modifiées depuis ${depuis} ` : "";
  console.log(`✅ Réindexation ${portee}terminée (${total} documents envoyés)`);
}

// Point d'entrée : on lance main(). Si une erreur survient, on l'affiche et on
// quitte avec un code d'erreur (1) pour signaler l'échec au terminal.
main().catch((err) => {
  console.error("❌ Réindexation échouée :", err);
  process.exit(1);
});
