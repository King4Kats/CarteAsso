"""
Produit apps/api/data/mots-fr.tsv.gz : le lexique qui sert à rendre lisibles les textes du RNA.

Le RNA écrit tous les noms en MAJUSCULES et toutes les descriptions SANS accents ni
apostrophes (« developper lacces a leducation »). Pour afficher « développer l'accès à
l'éducation », il faut savoir quels mots existent en français et comment ils s'écrivent :
on les tire du dictionnaire Hunspell de Grammalecte (livré avec LibreOffice, licence MPL 2.0),
dont on développe toutes les formes (pluriels, féminins, conjugaisons).

Lancement (une fois ; à relancer si le dictionnaire change) :
  python scripts/seo/mots_francais.py "C:/Program Files/LibreOffice/share/extensions/dict-fr"

Sortie, une ligne par forme SANS accent (clé) : « cle<TAB>forme ».
  - forme = la seule graphie accentuée possible (education -> éducation) ;
  - forme = « = » si la clé est elle-même un mot (a, ou, la, des, eleve si ambigu…) :
    on n'y touche pas, car « a » peut être « a » ou « à ».
"""
import gzip, os, re, sys, unicodedata
from collections import defaultdict

dossier = sys.argv[1]
sortie = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "data", "mots-fr.tsv.gz")

def flags(s):  # FLAG long : deux caractères par drapeau
    return [s[i:i + 2] for i in range(0, len(s), 2)]

sfx = defaultdict(list)
for ligne in open(os.path.join(dossier, "fr.aff"), encoding="utf-8"):
    p = ligne.split()
    if len(p) >= 5 and p[0] == "SFX":
        _, fl, strip, add, cond = p[:5]
        add, _, cont = add.partition("/")
        strip = "" if strip == "0" else strip
        add = "" if add == "0" else add
        sfx[fl].append((strip, add, re.compile(cond + "$"), flags(cont)))

formes = set()
nominales = set()  # noms et adjectifs, et leurs pluriels
def developper(mot, fls, profondeur=0):
    for fl in fls:
        for strip, add, cond, cont in sfx.get(fl, ()):
            if cond.search(mot) and mot.endswith(strip):
                f = mot[: len(mot) - len(strip)] + add
                formes.add(f)
                # Pluriel ou féminin d'un nom ou d'un adjectif (rien de retiré, s/x/e/es ajouté) :
                # « enquêtes », « chorégraphies », par opposition aux formes conjuguées.
                if profondeur == 0 and not strip and add in ("s", "x", "e", "es"):
                    nominales.add(f.lower())
                if cont and profondeur == 0:
                    developper(f, cont, 1)

with open(os.path.join(dossier, "fr.dic"), encoding="utf-8") as f:
    next(f)
    for ligne in f:
        ligne = ligne.strip().split("\t")[0].split(" ")[0]
        if not ligne or ligne.startswith("#"):
            continue
        mot, _, fl = ligne.partition("/")
        fls = flags(fl)
        if "()" not in fls and "{}" not in fls:  # NEEDAFFIX / mot interdit
            formes.add(mot)
            nominales.add(mot.lower())
        developper(mot, fls)

def sans_accent(s):
    return unicodedata.normalize("NFD", s).encode("ascii", "ignore").decode()

par_cle = defaultdict(set)
for f in formes:
    if not f or " " in f or "'" in f or "’" in f:
        continue
    if not re.fullmatch(r"[a-zA-ZàâäéèêëîïôöùûüçœæÀÂÄÉÈÊËÎÏÔÖÙÛÜÇŒÆ-]+", f):
        continue
    # La casse du dictionnaire est gardée : « Étienne » (nom propre), « SOS » (sigle).
    par_cle[sans_accent(f.lower().replace("œ", "oe").replace("æ", "ae"))].add(f)

# Graphies ambiguës les plus fréquentes dans le RNA, tranchées à la main (05/12/2026) :
# la forme sans accent existe en français mais est rare dans un objet d'association.
PREFERES = {}
for l in open(os.path.join(os.path.dirname(__file__), "mots_preferes.tsv"), encoding="utf-8"):
    l = l.split("#")[0].strip()
    if l:
        k, v = l.split()
        PREFERES[k] = v

def choisir(cle, fs):
    # Un nom l'emporte sur une forme conjuguée : « enquetes » -> enquêtes, pas enquêtés.
    # (sauf si le nom a lui-même la forme d'un participe : « développé », le mouvement)
    noms = [f for f in fs if f in nominales and not re.search(r"é(e?s?)$", f)]
    if len(noms) == 1:
        return noms[0]
    # « representes » : représentés (participe) plutôt que représentes (2e personne, rare ici).
    part = [f for f in fs if re.search(r"é(e?s?)$", f)]
    if cle.endswith("s") and part:
        return sorted(part)[0]
    return sorted(fs, key=lambda x: (x.count("é"), x))[0]  # sinon la moins accentuée


lignes = []
for cle, toutes in par_cle.items():
    fs = {f for f in toutes if f == f.lower()}       # noms communs
    propres = sorted(f for f in toutes if f != f.lower())  # noms propres, sigles
    if cle in PREFERES:      # forme sans accent rare (« comite ») : on prend l'accentuée
        val = PREFERES[cle]
    elif cle in fs:          # la forme sans accent existe : on ne touche pas
        val = "="
    elif len(fs) == 1:       # une seule graphie accentuée possible
        val = next(iter(fs))
    elif fs:                 # ambigu (developpe : développe / développé)
        val = choisir(cle, fs)
    else:                    # seulement un nom propre ou un sigle : « Étienne », « SOS »
        val = propres[0]
    lignes.append((cle, val))
# Tri par clé, à l'identique de la comparaison de chaînes de JavaScript : texte-rna.ts y
# cherche un mot par dichotomie. Les clés sont en ASCII (sans accent), donc pas de piège.
lignes.sort()
TAB, NL = chr(9), chr(10)
# Fins de ligne Unix, même sous Windows (sinon chaque valeur finit par un retour chariot).
with gzip.open(sortie, "wt", encoding="utf-8", newline=NL) as g:
    g.write(NL.join(c + TAB + v for c, v in lignes) + NL)
print(len(formes), "formes,", len(lignes), "clés ->", os.path.abspath(sortie), os.path.getsize(sortie), "octets")
