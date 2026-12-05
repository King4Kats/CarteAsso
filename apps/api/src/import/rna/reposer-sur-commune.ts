/**
 * Repose sur le CENTRE DE LEUR COMMUNE les associations sans position (location NULL),
 * à l'aide du référentiel officiel des communes (apps/api/data/communes-officielles.tsv,
 * voir src/seo/communes-officielles.ts), sans appel réseau.
 *
 * Pourquoi pas la Base Adresse Nationale (regeocode-missing.ts) : le 05/12/2026, pour
 * les 56 598 fiches qui étaient posées au point (0,0), la BAN n'en retrouvait que 38 %.
 * Elle ignore les codes postaux « cedex » (Brest Cedex 3, 29238) et ne couvre ni la
 * Nouvelle-Calédonie ni la Polynésie. Le référentiel, lui, rattache 99,6 % des fiches.
 *
 * Même convention que regeocode-missing.ts : léger décalage aléatoire pour que les points
 * d'une commune ne s'empilent pas, et meta.geoApprox = true (position approximative).
 *
 * Lancement : pnpm --filter @carteasso/api reposer:commune [-- --essai]
 *   --essai : compte seulement, n'écrit rien.
 */
import { Pool } from "pg";
import { getEnv } from "../../config/env";
import { communeOfficielle } from "../../seo/communes-officielles";

const LOT = 2000;
const JITTER = 0.004; // ~±200-300 m

async function main(): Promise<void> {
  const essai = process.argv.includes("--essai");
  const pool = new Pool({ connectionString: getEnv().DATABASE_URL });
  let curseur = "00000000-0000-0000-0000-000000000000";
  let vues = 0;
  let posees = 0;
  const introuvables = new Map<string, number>();

  for (;;) {
    const { rows } = await pool.query<{ id: string; department: string | null; city: string | null; postal_code: string | null }>(
      `SELECT id::text AS id, department, city, postal_code
         FROM associations
        WHERE location IS NULL AND id > $1::uuid
        ORDER BY id
        LIMIT ${LOT}`,
      [curseur],
    );
    if (rows.length === 0) break;
    curseur = rows[rows.length - 1].id;
    vues += rows.length;

    const ids: string[] = [], lngs: number[] = [], lats: number[] = [];
    for (const r of rows) {
      const c = r.department ? communeOfficielle(r.department, r.city, r.postal_code) : null;
      if (!c || c.lat == null || c.lon == null) {
        const k = `${r.department ?? "?"} | ${r.city ?? ""} | ${r.postal_code ?? ""}`;
        introuvables.set(k, (introuvables.get(k) ?? 0) + 1);
        continue;
      }
      ids.push(r.id);
      lngs.push(c.lon + (Math.random() - 0.5) * JITTER);
      lats.push(c.lat + (Math.random() - 0.5) * JITTER);
    }
    if (!essai && ids.length) {
      await pool.query(
        `UPDATE associations a
            SET location = ST_SetSRID(ST_MakePoint(v.lng, v.lat), 4326),
                meta = jsonb_set(COALESCE(a.meta, '{}'::jsonb), '{geoApprox}', 'true'::jsonb),
                updated_at = now()
           FROM unnest($1::uuid[], $2::float8[], $3::float8[]) AS v(id, lng, lat)
          WHERE a.id = v.id AND a.location IS NULL`,
        [ids, lngs, lats],
      );
    }
    posees += ids.length;
    console.log(`vues ${vues} · posées ${posees}${essai ? " (essai, rien écrit)" : ""}`);
  }

  const pire = [...introuvables.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log(`TERMINÉ : ${posees} associations posées sur leur commune, ${vues - posees} sans commune reconnue.`);
  for (const [k, n] of pire) console.log(`  ${n}  ${k}`);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
