#!/usr/bin/env bash
# =============================================================================
# rna-run.sh — Mise à jour mensuelle, AUTOMATIQUE, du Répertoire national des associations (RNA).
# =============================================================================
# Chaque mois (le 5), le workflow GitHub .github/workflows/fetch-rna.yml télécharge le RNA sur
# data.gouv.fr et le republie en Release « rna-latest » (rna_france.csv.gz, ~380 Mo). Ce script
# tourne CHAQUE NUIT par cron sur le serveur de production et ne fait rien tant que ce fichier n'a
# pas changé :
#
#   1. il lit sur l'API de GitHub la date du fichier de la Release (updated_at) et la compare à
#      celle du dernier import réussi, notée dans .rna_etat ;
#   2. si elle a changé : téléchargement, copie dans le conteneur de l'API, puis
#        pnpm import:rna -- --file … --mise-a-jour   (nouvelles, modifiées, dissoutes SEULEMENT :
#                                                      site web, catégorie, étiquettes et liens
#                                                      trouvés par le pipeline ne sont jamais touchés)
#        pnpm search:reindex -- --depuis <début>      (seules les fiches modifiées vont à Meilisearch)
#        pnpm reposer:commune                         (adresses que la BAN n'a pas trouvées)
#   3. il note la date du fichier dans .rna_etat (seulement si tout a réussi : un échec est retenté
#      la nuit suivante), efface le fichier, et envoie un mail de bilan (ou d'alerte).
#
# Garde-fou de la mise à jour : plus de 2 % de dissolutions d'un coup = fichier suspect, aucune
# dissolution appliquée ; le mail le signale par « Dissolutions sautées ».
#
# Installation (cron de l'utilisateur) :
#   45 4 * * * $HOME/carteasso/scripts/rna-run.sh >> $HOME/carteasso/.ca_rna.log 2>&1
# Lancer à la main : bash ~/carteasso/scripts/rna-run.sh     (FORCER=1 pour réimporter même sans changement ;
# A_BLANC=1 pour une simulation : rien n'est écrit en base ni dans .rna_etat ; PAUSE_MS=300 pour
# ralentir l'écriture, lot par lot, quand beaucoup de fiches changent, par exemple un rattrapage)
# =============================================================================
set -uo pipefail
cd "$HOME/carteasso" || exit 1

# Un seul import à la fois (amalia-run.sh prend le même verrou).
exec 9> "$HOME/carteasso/.imports.lock"
flock -w 10800 9 || { echo "$(date '+%F %T') un autre import tourne depuis plus de 3 h, abandon"; exit 0; }

ETAT="$HOME/carteasso/.rna_etat"
REPO="${RNA_REPO:-King4Kats/CarteAsso}"
TAG="${RNA_TAG:-rna-latest}"
FICHIER=rna_france.csv.gz
CONTENEUR=ca-api
FORCER="${FORCER:-}"
A_BLANC="${A_BLANC:-}"

dans_api() { docker exec "$CONTENEUR" sh -c "cd /app/apps/api && $1" 2>&1; }
alerte() {
  printf "Mise à jour du RNA : ÉCHEC (retentée la nuit prochaine).\n\n%b\n" "$1" \
    | python3 ca-notify.py "CarteAsso — ALERTE mise à jour du RNA"
}

echo "=== $(date '+%F %T') vérification du RNA (Release $TAG)"
courant=$(curl -fsS --max-time 60 "https://api.github.com/repos/$REPO/releases/tags/$TAG" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for a in d.get("assets", []):
    if a.get("name") == sys.argv[1]:
        print(a.get("updated_at") or "")
' "$FICHIER")
if [ -z "$courant" ]; then
  echo "GitHub ne répond pas ou fichier absent de la Release, on réessaiera demain"
  exit 0
fi
connu=$(cat "$ETAT" 2>/dev/null || true)
if [ "$courant" = "$connu" ] && [ -z "$FORCER" ]; then
  echo "inchangé ($courant)"
  exit 0
fi
echo "nouveau fichier ($courant, dernier import : ${connu:-aucun})"

T0=$(date -u +%FT%TZ)
mkdir -p data/rna
if ! curl -fsSL --retry 3 --max-time 1800 "https://github.com/$REPO/releases/download/$TAG/$FICHIER" -o "data/rna/$FICHIER"; then
  alerte "Téléchargement du fichier de la Release impossible."
  exit 1
fi
echo "téléchargé : $(du -h "data/rna/$FICHIER" | cut -f1)"
docker cp "data/rna/$FICHIER" "$CONTENEUR:/tmp/$FICHIER" && rm -f "data/rna/$FICHIER"

nettoyer() { docker exec "$CONTENEUR" rm -f "/tmp/$FICHIER"; rm -f "data/rna/$FICHIER"; }

sortie=$(dans_api "pnpm import:rna -- --file /tmp/$FICHIER --mise-a-jour ${A_BLANC:+--dry-run} ${PAUSE_MS:+--pause-ms $PAUSE_MS}")
code=$?
echo "$sortie" | tail -12
nettoyer
if [ $code -ne 0 ]; then
  alerte "L'import a échoué (code $code).\n$(echo "$sortie" | tail -8)"
  exit 1
fi
BILAN="$(echo "$sortie" | grep -E 'lues|écartées|nouvelles|modifiées|géocodées|dissoutes|dates de création|dates de dernière déclaration|Dissolutions sautées|terminée' | sed 's/^ */  /')"
if [ -n "$A_BLANC" ]; then
  echo "simulation : rien d'écrit"
  printf "%s\n" "$BILAN"
  exit 0
fi

reindex=$(dans_api "pnpm search:reindex -- --depuis $T0")
code=$?
echo "$reindex" | tail -3
if [ $code -ne 0 ]; then
  alerte "Fiches mises à jour, mais la réindexation de la recherche a échoué (code $code).\nÀ relancer : pnpm search:reindex -- --depuis $T0\n$(echo "$reindex" | tail -5)"
  exit 1
fi

reposer=$(dans_api "pnpm reposer:commune")
echo "$reposer" | tail -2
BILAN+=$'\n'"$(echo "$reindex" | grep -E 'Réindexation' | tail -1)"
BILAN+=$'\n'"$(echo "$reposer" | grep -E 'TERMINÉ' | tail -1)"

echo "$courant" > "$ETAT"
printf "Mise à jour du RNA (fichier du %s) faite automatiquement.\n\n%s\n" "${courant:0:10}" "$BILAN" \
  | python3 ca-notify.py "CarteAsso — RNA mis à jour"
echo "=== $(date '+%F %T') fin"
