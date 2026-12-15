/**
 * Géocodage des adresses importées (RNA, registre d'Alsace-Moselle…) : adresse → point GPS.
 *
 * Service public et gratuit : la Base Adresse Nationale (BAN). Deux façons de l'interroger :
 * - en masse : on lui envoie un petit CSV (une ligne par adresse), elle renvoie le même CSV
 *   complété des colonnes latitude/longitude. C'est le mode normal d'un import ;
 * - à l'unité : une requête par adresse, pour les cas isolés (ou quand le mode CSV échoue).
 *
 * Ce fichier était au départ dans l'import RNA ; il est partagé depuis l'arrivée du registre
 * des associations d'Alsace-Moselle (décembre 2026), qui a besoin exactement des mêmes appels.
 */
import { parse as parseSync } from "csv-parse/sync";
import { pointValide } from "./rna/coordonnees";

/** Ce que le géocodage a besoin de connaître d'une ligne importée. */
export interface LigneAGeocoder {
  /** Numéro d'ordre dans l'import : sert à retrouver la ligne dans la réponse de la BAN. */
  seq: number;
  address: string | null;
  postalCode: string | null;
  city: string | null;
}

export interface Point {
  lng: number;
  lat: number;
}

/** Met une valeur entre guillemets pour l'écrire sans risque dans un CSV (retours à la ligne et guillemets échappés). */
export function csvField(value: string): string {
  const v = value.replace(/[\r\n]+/g, " ");
  return `"${v.replace(/"/g, '""')}"`;
}

/** Géocodage unitaire (Base Adresse Nationale). Renvoie null si l'adresse n'est pas trouvée. */
export async function geocodeOne(baseUrl: string, query: string, postalCode: string): Promise<Point | null> {
  if (!query) return null;
  const url = new URL("/search/", baseUrl);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "1");
  if (postalCode) url.searchParams.set("postcode", postalCode);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      features?: Array<{ geometry: { coordinates: [number, number] } }>;
    };
    const f = data.features?.[0];
    return f ? { lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] } : null;
  } catch {
    return null;
  }
}

/**
 * Géocodage en masse via l'endpoint CSV de la BAN (/search/csv/).
 * Géocode tout un lot en une requête. Renvoie une Map seq → coordonnées
 * (les adresses non trouvées n'y figurent pas).
 */
export async function geocodeBatch(baseUrl: string, rows: LigneAGeocoder[]): Promise<Map<number, Point>> {
  const out = new Map<number, Point>();
  const todo = rows.filter((r) => r.address && r.postalCode);
  if (todo.length === 0) return out;

  // On fabrique un mini-CSV (seq + adresse) à renvoyer à la BAN pour qu'elle géocode tout d'un coup.
  const header = "seq,address,postcode,city";
  const body = todo
    .map((r) => [r.seq, csvField(r.address ?? ""), csvField(r.postalCode ?? ""), csvField(r.city ?? "")].join(","))
    .join("\n");
  const csv = `${header}\n${body}\n`;

  const form = new FormData();
  form.append("data", new Blob([csv], { type: "text/csv" }), "in.csv");
  form.append("columns", "address");
  form.append("columns", "city");
  form.append("postcode", "postcode");
  form.append("result_columns", "latitude");
  form.append("result_columns", "longitude");

  try {
    const res = await fetch(new URL("/search/csv/", baseUrl), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) return out;
    const text = await res.text();
    const recs = parseSync(text, {
      columns: true,
      relax_quotes: true,
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    for (const rec of recs) {
      // Adresse non trouvée = colonnes vides : surtout pas Number("") (= 0, point (0,0)).
      const p = pointValide(rec.latitude, rec.longitude);
      if (p) out.set(Number(rec.seq), p);
    }
  } catch {
    /* BAN indisponible : on renvoie ce qu'on a (rien). */
  }
  return out;
}
