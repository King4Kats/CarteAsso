/**
 * Date de création d'une association, telle que CarteAsso la garde dans `meta.dateCreation` :
 * une chaîne « AAAA-MM-JJ », ou null si la valeur du fichier n'est pas une vraie date.
 *
 * Le RNA (colonne date_creat) et le registre d'Alsace-Moselle (DATE_STATUTS_INITIAUX, sinon
 * DATE_INSCRIPTION) écrivent tous deux leurs dates en « AAAA-MM-JJ » ; on écarte les valeurs de
 * remplissage (« 0001-01-01 », années avant 1800) et les dates dans le futur.
 */
export function dateCreationValide(v: string | null | undefined): string | null {
  const m = (v ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const [, a, mo, j] = m;
  const annee = Number(a);
  if (annee < 1800 || Number(mo) < 1 || Number(mo) > 12 || Number(j) < 1 || Number(j) > 31) return null;
  const iso = `${a}-${mo}-${j}`;
  if (iso > new Date().toISOString().slice(0, 10)) return null;
  return iso;
}

/**
 * Date de DERNIÈRE DÉCLARATION au RNA (colonne date_decla), gardée dans `meta.dateDeclaration` :
 * changement de bureau, de statuts, d'adresse… C'est le meilleur signe de vie dont on dispose pour
 * toute la France : en 12/2026, 57 % des associations actives avaient déclaré quelque chose depuis
 * 2019, 43 % jamais rien depuis leur création. Sert à trier les listes des pages communes (les plus
 * vivantes d'abord). Même format et mêmes contrôles que la date de création.
 */
export const dateDeclarationValide = dateCreationValide;
