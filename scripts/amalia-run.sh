#!/usr/bin/env bash
# =============================================================================
# amalia-run.sh — Mise à jour mensuelle, AUTOMATIQUE, du registre des associations d'Alsace-Moselle.
# =============================================================================
# L'EPELFI publie le registre (portail AMALIA) sur data.gouv.fr, un jeu de données par département
# (57, 67, 68), environ une fois par mois mais sans date fixe (vers le 14). Ce script tourne CHAQUE
# NUIT par cron sur le serveur de production et ne fait rien tant que rien n'a changé :
#
#   1. pour chaque département, il lit sur l'API de data.gouv.fr la date de dernière modification
#      (last_modified) du fichier CSV, et la compare à celle du dernier import réussi, notée dans
#      le fichier d'état .amalia_etat (une ligne « 57 2026-12-14T03:12:45.000000+00:00 ») ;
#   2. pour chaque département dont le fichier a changé SEULEMENT :
#        pnpm import:amalia -- --dept NN          (télécharge le CSV, upsert, dépublie les radiées)
#        pnpm search:reindex -- --department NN   (réindexation partielle de Meilisearch)
#   3. s'il y a eu au moins un import : pnpm reposer:commune (adresses que la BAN n'a pas trouvées) ;
#   4. enregistre les nouvelles dates dans .amalia_etat (seulement pour les imports réussis : un
#      échec sera retenté la nuit suivante) et envoie un mail de bilan, ou d'alerte en cas d'échec.
#
# L'importeur a son propre garde-fou : un fichier qui compte moins de 90 % des fiches déjà publiées
# du département ne dépublie rien (fichier tronqué) ; le mail le signale par « Dépublication sautée ».
#
# Installation (cron de l'utilisateur, après les sauvegardes de la nuit) :
#   30 4 * * * $HOME/carteasso/scripts/amalia-run.sh >> $HOME/carteasso/.ca_amalia.log 2>&1
# Lancer à la main : bash ~/carteasso/scripts/amalia-run.sh       (FORCER=57 pour réimporter un département
# même s'il n'a pas changé : FORCER=57 bash ~/carteasso/scripts/amalia-run.sh ; FORCER=tous pour les trois)
# =============================================================================
set -uo pipefail
cd "$HOME/carteasso" || exit 1

# Un seul import à la fois, AMALIA ou RNA (rna-run.sh prend le même verrou) : si l'autre tourne,
# on attend qu'il finisse (3 h au plus) plutôt que de charger la base et la BAN en même temps.
exec 9> "$HOME/carteasso/.imports.lock"
flock -w 10800 9 || { echo "$(date '+%F %T') un autre import tourne depuis plus de 3 h, abandon"; exit 0; }

ETAT="$HOME/carteasso/.amalia_etat"
touch "$ETAT"
FORCER="${FORCER:-}"
CONTENEUR=ca-api

# Slugs data.gouv.fr des trois jeux de données (les mêmes que DEPARTEMENTS_AMALIA dans
# apps/api/src/import/amalia/importer.ts).
declare -A SLUG=(
  [57]=associations-de-droit-local-alsace-moselle-pour-le-departement-de-la-moselle-57
  [67]=associations-de-droit-local-alsace-moselle-pour-le-departement-du-bas-rhin-67
  [68]=associations-de-droit-local-alsace-moselle-pour-le-departement-du-haut-rhin-68
)

# Date de dernière modification du premier fichier CSV du jeu (vide si l'API ne répond pas).
date_fichier() {
  curl -fsS --max-time 60 "https://www.data.gouv.fr/api/1/datasets/$1/" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for r in d.get("resources", []):
    if (r.get("format") or "").lower() == "csv":
        print(r.get("last_modified") or "")
        break
'
}

# Commande dans le conteneur de l'API, depuis le dossier de l'API.
dans_api() { docker exec "$CONTENEUR" sh -c "cd /app/apps/api && $1" 2>&1; }

echo "=== $(date '+%F %T') vérification du registre d'Alsace-Moselle"
BILAN=""
ERREURS=""
IMPORTS=0
NOUVEL_ETAT=$(cat "$ETAT")

for dept in 57 67 68; do
  courant=$(date_fichier "${SLUG[$dept]}")
  if [ -z "$courant" ]; then
    echo "$dept : data.gouv.fr ne répond pas ou pas de CSV, on réessaiera demain"
    continue
  fi
  connu=$(awk -v d="$dept" '$1 == d { print $2 }' "$ETAT")
  if [ "$courant" = "$connu" ] && [ "$FORCER" != "$dept" ] && [ "$FORCER" != tous ]; then
    echo "$dept : inchangé ($courant)"
    continue
  fi

  echo "$dept : nouveau fichier ($courant, dernier import : ${connu:-aucun}) → import"
  sortie=$(dans_api "pnpm import:amalia -- --dept $dept")
  code=$?
  echo "$sortie" | tail -15
  if [ $code -ne 0 ]; then
    ERREURS+="Département $dept : l'import a échoué (code $code).\n$(echo "$sortie" | tail -8)\n\n"
    continue
  fi
  IMPORTS=$((IMPORTS + 1))

  reindex=$(dans_api "pnpm search:reindex -- --department $dept")
  code=$?
  echo "$reindex" | tail -3
  if [ $code -ne 0 ]; then
    ERREURS+="Département $dept : importé, mais la réindexation de la recherche a échoué (code $code).\n$(echo "$reindex" | tail -5)\n\n"
    continue
  fi

  # Lignes utiles du bilan de l'import (voir apps/api/src/import/amalia/cli.ts).
  BILAN+="Département $dept (fichier du ${courant:0:10}) :\n$(echo "$sortie" | grep -E 'lues|écartées|géocodées|enregistrées|dépubliées|Dépublication sautée|terminé' | sed 's/^ */  /')\n\n"
  # Import ET réindexation réussis : on retient la date du fichier.
  NOUVEL_ETAT=$(printf '%s\n' "$NOUVEL_ETAT" | awk -v d="$dept" '$1 != d && NF')
  NOUVEL_ETAT=$(printf '%s\n%s %s\n' "$NOUVEL_ETAT" "$dept" "$courant" | awk 'NF' | sort)
done

if [ "$IMPORTS" -gt 0 ]; then
  reposer=$(dans_api "pnpm reposer:commune")
  code=$?
  echo "$reposer" | tail -2
  if [ $code -ne 0 ]; then
    ERREURS+="Le placement au centre de la commune (reposer:commune) a échoué (code $code).\n\n"
  else
    BILAN+="$(echo "$reposer" | grep -E 'TERMINÉ' | tail -1)\n"
  fi
fi

printf '%s\n' "$NOUVEL_ETAT" | awk 'NF' > "$ETAT"

if [ -n "$ERREURS" ]; then
  printf "Mise à jour du registre d'Alsace-Moselle : ÉCHEC (retentée la nuit prochaine).\n\n%b%b" "$ERREURS" "$BILAN" \
    | python3 ca-notify.py "CarteAsso — ALERTE import Alsace-Moselle"
elif [ "$IMPORTS" -gt 0 ]; then
  printf "Mise à jour du registre d'Alsace-Moselle (EPELFI, data.gouv.fr) faite automatiquement.\n\n%b" "$BILAN" \
    | python3 ca-notify.py "CarteAsso — registre d'Alsace-Moselle mis à jour"
fi
echo "=== $(date '+%F %T') fin ($IMPORTS import(s))"
