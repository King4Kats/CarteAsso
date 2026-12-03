"""
Construit apps/api/data/communes-officielles.tsv : le référentiel officiel des communes
(nom exact, code INSEE, codes postaux, centre, population), plus les anciennes communes
« déléguées » ou « associées » rattachées à leur commune nouvelle.

Pourquoi : le RNA écrit la même commune de dix façons (« La    Roche-sur-Yon »,
« Roche-sur-Yon », « LA ROCHE-SUR-YON », « Lucon » sans cédille…). Sans référentiel,
CarteAsso publiait une page par orthographe : La Roche-sur-Yon était éclatée en une
douzaine de pages, que Google voyait comme des doublons faibles. L'API s'en sert pour
regrouper toutes les variantes sous le nom officiel (voir apps/api/src/seo/communes-officielles.ts).

Source : geo.api.gouv.fr (API Géo d'Etalab, Licence Ouverte), aucune clé.
Utilisation (une fois par an suffit, au 1er janvier les communes nouvelles changent) :
    python scripts/seo/communes_officielles.py
"""
import json
import pathlib
import urllib.request

SORTIE = pathlib.Path(__file__).resolve().parents[2] / "apps" / "api" / "data" / "communes-officielles.tsv"
API = "https://geo.api.gouv.fr"


def lire(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "CarteAsso-referentiel/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def propre(s: str) -> str:
    # Le TSV n'a ni tabulation ni retour à la ligne dans ses champs.
    return " ".join(str(s).split())


def main() -> None:
    communes = lire(f"{API}/communes?fields=nom,code,codesPostaux,codeDepartement,centre,population&format=json")
    anciennes = lire(f"{API}/communes_associees_deleguees?fields=nom,code,codeDepartement,chefLieu,type&format=json")
    lignes = ["#type\tdep\tcode\tnom\tcodes_postaux\tlat\tlon\tpopulation\tchef_lieu"]
    for c in sorted(communes, key=lambda x: x["code"]):
        lon, lat = (c.get("centre") or {}).get("coordinates", [None, None])
        lignes.append("\t".join([
            "C", c["codeDepartement"], c["code"], propre(c["nom"]), ",".join(c.get("codesPostaux") or []),
            "" if lat is None else f"{lat:.5f}", "" if lon is None else f"{lon:.5f}",
            str(c.get("population") or 0), "",
        ]))
    for a in sorted(anciennes, key=lambda x: x["code"]):
        if not a.get("chefLieu"):
            continue
        lignes.append("\t".join(["D", a["codeDepartement"], a["code"], propre(a["nom"]), "", "", "", "0", a["chefLieu"]]))
    SORTIE.parent.mkdir(parents=True, exist_ok=True)
    SORTIE.write_text("\n".join(lignes) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(communes)} communes, {len(anciennes)} anciennes communes -> {SORTIE}")


if __name__ == "__main__":
    main()
