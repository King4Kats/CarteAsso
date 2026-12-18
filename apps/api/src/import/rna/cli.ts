/**
 * Point d'entrée en ligne de commande (CLI) de l'import RNA.
 * Le RNA est le répertoire national des associations françaises.
 * Ce fichier lit les options tapées dans le terminal (--file, --covered-only, etc.),
 * lance l'import via importRna(), puis affiche un petit bilan chiffré.
 * Il ne contient pas la logique d'import elle-même : elle est dans importer.ts.
 */
import * as path from "node:path";
import { importRna, type ImportOptions } from "./importer";
import { mettreAJourRna } from "./mise-a-jour";

/**
 * CLI d'import RNA.
 *
 *   # fichier national agrégé (CSV) data.gouv, périmètre couvert uniquement :
 *   pnpm import:rna -- --file data/rna/rna_waldec.csv --covered-only
 *
 *   # dump départemental historique (Latin-1) :
 *   pnpm import:rna -- --file data/rna/rna_waldec_44.csv --encoding latin1
 *
 *   # échantillon embarqué (hors-ligne, sans géocodage) :
 *   pnpm import:rna -- --sample --no-geocode
 *
 *   # mise à jour MENSUELLE d'une base déjà remplie (nouvelles, modifiées, dissoutes seulement ;
 *   # site web, catégorie, étiquettes et liens trouvés par le pipeline ne sont jamais touchés) :
 *   pnpm import:rna -- --file data/rna/rna_france.csv.gz --mise-a-jour
 */
/**
 * Lit les options passées dans le terminal et les transforme en objet.
 * On part de valeurs par défaut, puis on parcourt les arguments un par un :
 * chaque "--xxx" reconnu modifie une option. Un "--xxx" inconnu est ignoré (avec un avertissement).
 */
function parseArgs(argv: string[]): ImportOptions & { sample: boolean; miseAJour: boolean; pauseMs?: number } {
  const opts: ImportOptions & { sample: boolean; miseAJour: boolean; pauseMs?: number } = {
    file: "",
    geocode: "bulk",
    coveredOnly: false,
    status: "published",
    encoding: "utf8",
    dryRun: false,
    sample: false,
    miseAJour: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--file": opts.file = argv[++i]; break;
      case "--limit": opts.limit = Number(argv[++i]); break;
      case "--batch-size": opts.batchSize = Number(argv[++i]); break;
      case "--encoding": opts.encoding = argv[++i] as BufferEncoding; break;
      case "--no-geocode": opts.geocode = "none"; break;
      case "--geocode-single": opts.geocode = "single"; break;
      case "--covered-only": opts.coveredOnly = true; break;
      case "--status": opts.status = argv[++i] as ImportOptions["status"]; break;
      case "--dry-run": opts.dryRun = true; break;
      case "--sample": opts.sample = true; break;
      case "--mise-a-jour": opts.miseAJour = true; break;
      case "--pause-ms": opts.pauseMs = Number(argv[++i]); break;
      case "--": break; // séparateur pnpm, ignoré silencieusement
      default:
        if (a) console.warn(`option inconnue ignorée : ${a}`);
    }
  }
  return opts;
}

/**
 * Programme principal : prépare le chemin du fichier, lance l'import, affiche le bilan.
 * Si aucun fichier n'est fourni, on affiche l'aide et on quitte en erreur.
 */
async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.sample && !opts.file) {
    opts.file = path.join(__dirname, "..", "data", "rna-sample.csv");
  } else if (opts.file && !path.isAbsolute(opts.file)) {
    // pnpm exécute le script depuis apps/api ; on résout --file depuis le dossier d'appel.
    opts.file = path.resolve(process.env.INIT_CWD || process.cwd(), opts.file);
  }
  if (!opts.file) {
    console.error("Usage : pnpm import:rna -- --file <chemin.csv> [--covered-only] [--encoding latin1] [--limit N] [--no-geocode|--geocode-single]");
    console.error("    ou : pnpm import:rna -- --sample");
    process.exit(1);
  }

  if (opts.miseAJour) {
    console.log(`📥 Mise à jour du RNA depuis ${opts.file}${opts.dryRun ? " (simulation)" : ""}`);
    const t0 = Date.now();
    const r = await mettreAJourRna({ file: opts.file, encoding: opts.encoding, batchSize: opts.batchSize, dryRun: opts.dryRun, pauseMs: opts.pauseMs });
    console.log("─".repeat(40));
    console.log(`  lues        : ${r.lues}`);
    console.log(`  écartées    : ${r.ecartees}  (sans identifiant ou sans nom)`);
    console.log(`  nouvelles   : ${r.nouvelles}`);
    console.log(`  modifiées   : ${r.modifiees}  (dont ${r.demenagees} changements d'adresse)`);
    console.log(`  géocodées   : ${r.geocodees}`);
    console.log(`  dissoutes   : ${r.dissoutes}  (dépubliées)`);
    console.log(`  dates de création ajoutées ou corrigées : ${r.datesCreation}`);
    console.log(`  dates de dernière déclaration ajoutées ou corrigées : ${r.datesDeclaration}`);
    if (r.dissolutionsSautees) console.log(`⚠️  Dissolutions sautées : ${r.dissolutionsSautees}`);
    console.log(`✅ mise à jour terminée en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log("ℹ️  Pense à `pnpm search:reindex -- --depuis <date de début>` puis `pnpm reposer:commune`.");
    return;
  }

  console.log(`📥 Import RNA depuis ${opts.file} (géocodage: ${opts.geocode}, encodage: ${opts.encoding})`);
  const t0 = Date.now();
  const report = await importRna(opts);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);

  console.log("─".repeat(40));
  console.log(`  lues        : ${report.read}`);
  console.log(`  ignorées    : ${report.skipped}`);
  console.log(`  géocodées   : ${report.geocoded}`);
  console.log(`  enregistrées: ${report.upserted}`);
  console.log(`✅ terminé en ${dt}s`);
  console.log("ℹ️  Pense à `pnpm search:reindex`.");
}

// On lance le programme. Si une erreur remonte, on l'affiche et on quitte en code 1 (échec).
main().catch((err) => {
  console.error("❌ Import échoué :", err);
  process.exit(1);
});
