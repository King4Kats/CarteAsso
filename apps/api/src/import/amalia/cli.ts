/**
 * Ligne de commande de l'import du registre des associations d'Alsace-Moselle (AMALIA).
 *
 *   # les trois départements, fichiers téléchargés depuis data.gouv.fr (dernière version) :
 *   pnpm import:amalia
 *
 *   # un seul département :
 *   pnpm import:amalia -- --dept 67
 *
 *   # un fichier déjà téléchargé, sans écrire en base (contrôle) :
 *   pnpm import:amalia -- --dept 68 --file data/amalia/68-opendatas.csv --dry-run
 *
 * Après l'import : `pnpm search:reindex -- --department 57` (puis 67, 68) pour la recherche,
 * et `pnpm reposer:commune` pour poser au centre de leur commune les adresses introuvables.
 * La logique d'import est dans importer.ts ; ce fichier ne fait que lire les options,
 * télécharger les fichiers et afficher le bilan.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { DEPARTEMENTS_AMALIA, importAmalia, type ImportAmaliaOptions } from "./importer";

interface Options {
  depts: string[];
  file: string;
  dossier: string;
  limit?: number;
  batchSize?: number;
  geocode: ImportAmaliaOptions["geocode"];
  dryRun: boolean;
  garder: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    depts: Object.keys(DEPARTEMENTS_AMALIA),
    file: "",
    dossier: "data/amalia",
    geocode: "bulk",
    dryRun: false,
    garder: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--dept": {
        const d = argv[++i];
        opts.depts = d === "tous" ? Object.keys(DEPARTEMENTS_AMALIA) : [d];
        break;
      }
      case "--file": opts.file = argv[++i]; break;
      case "--dossier": opts.dossier = argv[++i]; break;
      case "--limit": opts.limit = Number(argv[++i]); break;
      case "--batch-size": opts.batchSize = Number(argv[++i]); break;
      case "--no-geocode": opts.geocode = "none"; break;
      case "--geocode-single": opts.geocode = "single"; break;
      case "--dry-run": opts.dryRun = true; break;
      case "--garder": opts.garder = true; break;
      case "--": break; // séparateur pnpm, ignoré
      default:
        if (a) console.warn(`option inconnue ignorée : ${a}`);
    }
  }
  return opts;
}

/** Dossier d'appel : pnpm lance le script depuis apps/api, mais l'utilisateur tape depuis la racine. */
function depuisAppel(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.env.INIT_CWD || process.cwd(), p);
}

/**
 * Adresse du CSV courant d'un département, lue sur la fiche data.gouv.fr du jeu de données
 * (l'adresse du fichier change à chaque mise à jour mensuelle : on ne la fige pas).
 */
async function adresseCsv(dept: string): Promise<string> {
  const { dataset } = DEPARTEMENTS_AMALIA[dept];
  const res = await fetch(`https://www.data.gouv.fr/api/1/datasets/${dataset}/`, {
    headers: { "User-Agent": "CarteAsso import AMALIA (carteasso.fr)" },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`data.gouv.fr répond ${res.status} pour le jeu ${dataset}`);
  const fiche = (await res.json()) as { resources?: Array<{ url?: string; format?: string; last_modified?: string }> };
  const csv = (fiche.resources ?? []).find((r) => (r.format ?? "").toLowerCase() === "csv" && r.url);
  if (!csv?.url) throw new Error(`aucun fichier CSV sur la fiche data.gouv.fr du jeu ${dataset}`);
  console.log(`   fichier du ${csv.last_modified?.slice(0, 10) ?? "?"} : ${csv.url}`);
  return csv.url;
}

/** Télécharge le CSV d'un département dans le dossier donné ; renvoie le chemin local. */
async function telecharger(dept: string, dossier: string): Promise<string> {
  const url = await adresseCsv(dept);
  fs.mkdirSync(dossier, { recursive: true });
  const dest = path.join(dossier, `${dept}-opendatas.csv`);
  const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok || !res.body) throw new Error(`téléchargement impossible (${res.status}) : ${url}`);
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), fs.createWriteStream(dest));
  const mo = (fs.statSync(dest).size / 1_000_000).toFixed(1);
  console.log(`   téléchargé : ${dest} (${mo} Mo)`);
  return dest;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.file && opts.depts.length !== 1) {
    console.error("--file demande un seul département : --dept 57|67|68 --file <chemin.csv>");
    process.exit(1);
  }
  for (const d of opts.depts) {
    if (!DEPARTEMENTS_AMALIA[d]) {
      console.error(`Département ${d} inconnu : le registre AMALIA couvre 57, 67 et 68 (ou « tous »).`);
      process.exit(1);
    }
  }

  const dossier = depuisAppel(opts.dossier);
  for (const dept of opts.depts) {
    const { nom } = DEPARTEMENTS_AMALIA[dept];
    console.log(`📥 Registre d'Alsace-Moselle — ${nom} (${dept}) ; géocodage : ${opts.geocode}${opts.dryRun ? " ; simulation" : ""}`);
    const fichier = opts.file ? depuisAppel(opts.file) : await telecharger(dept, dossier);
    const t0 = Date.now();
    const bilan = await importAmalia({
      file: fichier,
      departement: dept,
      limit: opts.limit,
      batchSize: opts.batchSize,
      geocode: opts.geocode,
      dryRun: opts.dryRun,
      depublierAbsentes: true,
    });
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log("─".repeat(40));
    console.log(`  lues        : ${bilan.read}`);
    console.log(`  écartées    : ${bilan.skipped}  (dissoutes, radiées, non conformes, hors département)`);
    console.log(`  géocodées   : ${bilan.geocoded}`);
    console.log(`  enregistrées: ${bilan.upserted}`);
    console.log(`  dépubliées  : ${bilan.depubliees}`);
    if (bilan.depublicationSautee) console.log(`⚠️  Dépublication sautée : ${bilan.depublicationSautee}`);
    console.log(`✅ ${nom} terminé en ${dt}s`);
    if (!opts.file && !opts.garder) fs.rmSync(fichier, { force: true });
  }
  console.log("ℹ️  Pense à `pnpm search:reindex -- --department <dept>` pour chaque département importé,");
  console.log("    puis `pnpm reposer:commune` pour les adresses que la BAN n'a pas trouvées.");
}

main().catch((err) => {
  console.error("❌ Import AMALIA échoué :", err);
  process.exit(1);
});
