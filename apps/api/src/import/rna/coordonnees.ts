/**
 * Lecture d'un couple latitude/longitude venu d'un CSV (réponse de la Base Adresse
 * Nationale, ou colonnes du fichier importé).
 *
 * Pourquoi un utilitaire : quand la BAN ne trouve pas une adresse, elle renvoie des
 * colonnes latitude/longitude VIDES. Or Number("") vaut 0, et 0 passe Number.isFinite :
 * l'import posait ces associations au point (0,0), au large de l'Afrique. Mesuré le
 * 03/12/2026 : 56 598 fiches publiées dans ce cas (corrigées le 05/12/2026).
 */

/** Coordonnées utilisables, ou null (vide, illisible, hors limites, ou point (0,0)). */
export function pointValide(latTxt: string | null | undefined, lngTxt: string | null | undefined): { lat: number; lng: number } | null {
  const a = (latTxt ?? "").trim();
  const b = (lngTxt ?? "").trim();
  if (!a || !b) return null;
  const lat = Number(a);
  const lng = Number(b);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  // Aucune association française n'est au point (0,0) : c'est toujours une valeur par défaut.
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) return null;
  return { lat, lng };
}
