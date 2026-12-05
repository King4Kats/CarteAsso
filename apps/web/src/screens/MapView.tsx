/**
 * MapView : l'écran principal de la carte interactive.
 * On affiche une carte Leaflet (librairie de cartes web) avec les associations
 * d'un département, regroupées en "clusters" (paquets de points proches, Supercluster), plus
 * une barre de recherche et des filtres par catégorie.
 * Cliquer sur un point ouvre la fiche détaillée de l'association (AssoSheet).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import Supercluster, { type ClusterProperties } from "supercluster";
import { api, type Association, type GeoPoint, type Suggestion } from "../lib/api";
import { CATEGORIES, catById } from "../lib/categories";
import { Logo } from "../components/Logo";
import { Icon } from "../components/Icon";
import { SearchBar } from "../components/SearchBar";
import { AssoSheet } from "../components/AssoSheet";
import type { ExploreOpts } from "./Landing";
import type { DeptMeta } from "../data/departements";

// Regroupement des points : au-delà de ce zoom, les associations ne sont plus regroupées.
const CLUSTER_MAX_ZOOM = 16;
// Associations posées EXACTEMENT au même endroit (souvent le centre de la commune, faute
// d'adresse précise) : au-delà du zoom de regroupement, elles s'empilaient et n'en
// montraient qu'une (« 9 assos ici », puis un seul point au zoom suivant, vu le 05/12/2026).
// On les écarte en cercle autour de leur position, comme le faisait leaflet.markercluster.
// Au-delà de ECART_MAX, la spirale devient illisible (vu à La Roche-sur-Yon le 05/12/2026) :
// une pastille liste les associations. Au-delà du zoom 16, un groupe s'écarte tout seul
// jusqu'à ECART_AUTO ; plus gros, il reste une pastille qu'un clic ouvre.
const ECART_MAX = 20;
const ECART_AUTO = 8;
const LISTE_MAX = 300;

/** Positions (en pixels, autour de 0,0) des points écartés : un cercle jusqu'à 10 points,
 *  une spirale au-delà (même principe que le « spiderfy » de leaflet.markercluster). */
function positionsEcartees(n: number): [number, number][] {
  if (n <= 10) {
    const r = Math.max(30, (n * 34) / (2 * Math.PI));
    return Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n - Math.PI / 2;
      return [r * Math.cos(a), r * Math.sin(a)];
    });
  }
  const res: [number, number][] = [];
  let longueur = 26; let angle = 0;
  for (let i = 0; i < n; i++) {
    angle += 32 / longueur + i * 0.0005;
    res.push([longueur * Math.cos(angle), longueur * Math.sin(angle)]);
    longueur += (6 * 2 * Math.PI) / angle;
  }
  return res;
}
const CAT_IDS = CATEGORIES.map((c) => c.id);
type PinProps = { id: string; name: string; city: string; cat: string; approx: boolean };
type CatCounts = Record<string, number>;
const emptyCounts = (): CatCounts => Object.fromEntries(CAT_IDS.map((k) => [k, 0]));
/** Échappe le texte inséré dans le HTML des marqueurs (noms venus du registre). */
const esc = (t: string) => t.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));

// Barre de filtres : une pastille cliquable par catégorie. Cliquer active/désactive
// le filtre. Un bouton "Tout afficher" apparait dès qu'au moins un filtre est actif.
// (`active` = liste des id de catégories actuellement sélectionnées.)
/** Normalise un nom de ville pour comparer sans accents/casse/espaces multiples
 *  (la base contient parfois "La   Roche-sur-Yon" avec plusieurs espaces). */
function normCity(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}
/** Nettoie l'affichage d'une ville (espaces multiples -> un seul). */
function cleanCity(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function FilterBar({ active, onToggle, onClear }: { active: string[]; onToggle: (id: string) => void; onClear: () => void }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "nowrap" }}>
      {CATEGORIES.map((c) => {
        const on = active.includes(c.id);
        return (
          <button
            key={c.id}
            onClick={() => onToggle(c.id)}
            style={{
              display: "inline-flex", alignItems: "center", gap: 7, flexShrink: 0,
              height: 34, padding: "0 13px 0 11px", borderRadius: "var(--radius-pill)",
              border: on ? `1.5px solid ${c.color}` : "1.5px solid var(--hairline)",
              background: on ? `color-mix(in srgb, ${c.color} 12%, white)` : "var(--bg)",
              color: on ? c.color : "var(--ink-2)",
              cursor: "pointer", fontFamily: "var(--font)", fontWeight: 700, fontSize: 13,
              letterSpacing: "-0.01em", transition: "all .14s",
            }}
          >
            <span style={{ width: 9, height: 9, borderRadius: "50%", background: c.color, opacity: on ? 1 : 0.55 }} />
            {c.label}
          </button>
        );
      })}
      {active.length > 0 && (
        <button onClick={onClear} style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0, height: 34, padding: "0 12px", borderRadius: "var(--radius-pill)", border: 0, background: "transparent", color: "var(--muted)", cursor: "pointer", fontFamily: "var(--font)", fontWeight: 700, fontSize: 13 }}>
          <Icon name="close" size={14} stroke={2.4} /> Tout afficher
        </button>
      )}
    </div>
  );
}

// Composant principal de l'écran carte.
// - `initial` : options de départ (recherche, catégorie, asso à ouvrir) venant de la page d'accueil.
// - `onHome` / `onPortal` : fonctions pour revenir à l'accueil ou à la liste des territoires.
// - `dept` : le département affiché (sert à limiter les données à ce territoire).
export function MapView({ initial, onHome, onPortal, dept }: {
  initial: ExploreOpts;
  onHome: () => void;
  onPortal?: () => void;
  dept?: DeptMeta | null;
}) {
  // États React (données qui, quand elles changent, redessinent l'écran) :
  const [q, setQ] = useState(initial.q || "");                                  // texte tapé dans la recherche
  const [cats, setCats] = useState<string[]>(initial.cat ? [initial.cat] : []); // filtres catégories actifs
  const [points, setPoints] = useState<GeoPoint[]>([]);                         // tous les points géographiques des assos
  const [openAsso, setOpenAsso] = useState<Association | null>(null);           // asso dont la fiche est ouverte
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);             // propositions auto de la recherche
  const [keywords, setKeywords] = useState<string[]>([]);                       // mots-clés actifs = filtre carte (croisés en ET)
  const [kwIds, setKwIds] = useState<Record<string, string[]>>({});             // mot-clé (minuscule) -> ids des assos qui matchent

  // Références (valeurs gardées entre les rendus, sans redessiner l'écran) :
  const mapRef = useRef<L.Map | null>(null);                                    // l'objet carte Leaflet
  const mapElRef = useRef<HTMLDivElement>(null);                                // la balise HTML qui contient la carte
  const layerRef = useRef<L.LayerGroup | null>(null);                           // les paquets et points dessinés
  const [loading, setLoading] = useState(true);                                 // points du département en cours de chargement
  // Paquet indivisible ouvert en cercle par un clic, avec le zoom où il l'a été : refermé
  // si le zoom change ou au clic dans le vide, mais PAS quand on ouvre la fiche d'un de ses
  // points (la carte se recentre sans changer de zoom) : on peut les parcourir un par un.
  const ecarteRef = useRef<{ id: number | string; zoom: number } | null>(null);
  // Dernière zone dessinée (marge comprise) : un glissé qui y reste ne redessine rien.
  const dessineRef = useRef<{ bounds: L.LatLngBounds; zoom: number; index: unknown } | null>(null);
  const didFitRef = useRef(false);                                              // recentrage initial déjà fait ?

  /* ---- points carte : chargés UNE FOIS par département (fluide ensuite, pas de
          rechargement à chaque déplacement). Plafond serveur (~20 000) pour borner
          le coût ; le rendu « marqueurs visibles seulement » garde le zoom fluide. ---- */
  useEffect(() => {
    didFitRef.current = false;
    setLoading(true);
    api.geojson({ located: true, department: dept?.code })
      .then(setPoints).catch(() => setPoints([])).finally(() => setLoading(false));
  }, [dept?.code]);


  // Déplace en douceur la carte vers une association (animation de "vol").
  const flyTo = useCallback((a: Association) => {
    const m = mapRef.current;
    if (!m || a.lat == null || a.lng == null) return;
    if (m.getZoom() < 11) { m.flyTo([a.lat, a.lng], 11, { duration: 0.7 }); return; }
    // Déjà assez zoomé : on ne bouge la carte que si le point est caché (hors écran ou sous
    // la fiche, qui couvre la droite). Avant le 05/12/2026, chaque clic relançait une
    // animation, puis redessinait tous les points, sous le voile flouté de la fiche :
    // passer d'un point à l'autre d'une rosace était saccadé.
    const taille = m.getSize();
    const fiche = Math.min(440, taille.x * 0.92);
    const pt = m.latLngToContainerPoint([a.lat, a.lng]);
    const libre = taille.x - fiche - 40;
    const visible = libre > 120 ? pt.x > 40 && pt.x < libre : pt.x > 20 && pt.x < taille.x - 20;
    if (visible && pt.y > 140 && pt.y < taille.y - 40) return;
    const cible = m.containerPointToLatLng([libre > 120 ? libre / 2 + 20 : taille.x / 2, taille.y / 2]);
    const centre = m.getCenter();
    m.panTo([centre.lat + (a.lat - cible.lat), centre.lng + (a.lng - cible.lng)], { duration: 0.4 });
  }, []);

  // Ouvre la fiche d'une asso déjà chargée et recentre la carte dessus.
  const openAssoFn = useCallback((a: Association) => { setOpenAsso(a); flyTo(a); }, [flyTo]);

  // Va chercher l'asso complète auprès de l'API à partir de son identifiant, puis l'ouvre.
  const openById = useCallback(async (id: string) => {
    try { const a = await api.get(id); openAssoFn(a); } catch { /* ignore */ }
  }, [openAssoFn]);

  /* ---- recherche par VILLE -> zoom carte ---- */
  // Index des villes présentes : nom normalisé -> { affichage, points de la ville }.
  const cityIndex = useMemo(() => {
    const m = new Map<string, { name: string; pts: GeoPoint[] }>();
    for (const p of points) {
      if (!p.city) continue;
      const key = normCity(p.city);
      if (!key) continue;
      let e = m.get(key);
      if (!e) { e = { name: cleanCity(p.city), pts: [] }; m.set(key, e); }
      e.pts.push(p);
    }
    return m;
  }, [points]);

  // Villes proposées pour le texte tapé (max 4) : celles qui commencent par le texte
  // d'abord, puis les plus fournies. Rien tant qu'on a tapé moins de 2 caractères.
  const cityMatches = useMemo(() => {
    const t = normCity(q);
    if (t.length < 2) return [] as { name: string; count: number }[];
    const out: { name: string; count: number; starts: boolean }[] = [];
    for (const [key, e] of cityIndex) {
      if (key.includes(t)) out.push({ name: e.name, count: e.pts.length, starts: key.startsWith(t) });
    }
    out.sort((a, b) => (a.starts === b.starts ? b.count - a.count : a.starts ? -1 : 1));
    return out.slice(0, 4).map(({ name, count }) => ({ name, count }));
  }, [q, cityIndex]);

  // Zoome la carte sur une ville (ajuste la vue pour montrer toutes ses associations).
  const zoomToCity = useCallback((name: string) => {
    const e = cityIndex.get(normCity(name));
    const m = mapRef.current;
    if (!e || !m || e.pts.length === 0) return;
    const bounds = L.latLngBounds(e.pts.map((p) => [p.lat, p.lng] as [number, number]));
    m.fitBounds(bounds, { padding: [70, 70], maxZoom: 14, animate: true, duration: 0.7 });
  }, [cityIndex]);

  // Touche Entrée / bouton "Go" : si le texte correspond à une ville, on zoome dessus ;
  // sinon on ouvre la 1re association proposée.
  /* ---- filtre par MOTS-CLÉS (chips) : masque les points dont le titre/descriptif
          ne contient pas le(s) mot(s). Plusieurs mots = croisement en ET. ---- */
  // Ajoute le texte tapé comme mot-clé, et récupère en fond les ids des assos qui
  // matchent (nom OU descriptif RNA, via Meili → gère synonymes "music"/"musique").
  const addKeyword = useCallback((raw: string) => {
    const w = raw.trim();
    if (!w) return;
    const key = w.toLowerCase();
    setKeywords((ks) => (ks.some((k) => k.toLowerCase() === key) ? ks : [...ks, w]));
    setQ("");
    if (!(key in kwIds)) {
      api.matchIds(w, dept?.code).then((ids) => setKwIds((m) => ({ ...m, [key]: ids }))).catch(() => {});
    }
  }, [kwIds, dept?.code]);

  const removeKeyword = useCallback((w: string) => {
    setKeywords((ks) => ks.filter((k) => k !== w));
  }, []);

  // Entrée / "Go" : si le texte est une ville -> zoom ; sinon -> ajoute un mot-clé de filtre.
  const onSearchSubmit = useCallback(() => {
    if (cityMatches.length > 0) { zoomToCity(cityMatches[0].name); setOpenAsso(null); }
    else if (q.trim()) addKeyword(q);
  }, [cityMatches, zoomToCity, q, addKeyword]);

  // Intersection des ids de tous les mots-clés (= croisement ET). null = aucun filtre mot-clé.
  const keywordIds = useMemo(() => {
    if (keywords.length === 0) return null;
    let acc: Set<string> | null = null;
    for (const w of keywords) {
      const ids = kwIds[w.toLowerCase()];
      if (!ids) continue; // pas encore chargé : on l'ignore (le filtre s'affine à l'arrivée)
      const s = new Set(ids);
      acc = acc === null ? s : new Set([...acc].filter((id) => s.has(id)));
    }
    return acc;
  }, [keywords, kwIds]);

  /* ---- suggestions (Meili) ---- */
  // À chaque frappe, on demande au moteur de recherche (Meilisearch) jusqu'à 6 propositions.
  // Le setTimeout/clearTimeout fait un "debounce" (on attend 160 ms de pause avant d'envoyer)
  // pour ne pas lancer une requête à chaque lettre tapée.
  useEffect(() => {
    const t = q.trim();
    if (!t) { setSuggestions([]); return; }
    const id = setTimeout(() => { api.suggest(t, 6, dept?.code).then(setSuggestions).catch(() => setSuggestions([])); }, 160);
    return () => clearTimeout(id);
  }, [q, dept?.code]);

  /* ---- filtrage des points carte par categorie uniquement (pas par texte = freeze) ---- */
  // On ne garde que les points dont la catégorie est cochée. Si aucun filtre, on garde tout.
  // useMemo = on recalcule seulement quand `points` ou `cats` changent (évite des recalculs inutiles).
  const filteredPoints = useMemo(() => {
    return points.filter((p) =>
      (cats.length === 0 || cats.includes(p.categoryId)) &&
      (keywordIds === null || keywordIds.has(p.id))
    );
  }, [points, cats, keywordIds]);

  /* ---- init Leaflet (une fois) ---- */
  // Crée la carte au premier affichage : centre sur la Vendée, choisit le fond de carte
  // OpenStreetMap France (les "tiles" = petites images qui composent la carte).
  // Le `return () => map.remove()` nettoie la carte quand on quitte l'écran.
  useEffect(() => {
    if (mapRef.current || !mapElRef.current) return;
    // Vue de départ : la France entière (et plus la Vendée), recadrée dès l'arrivée des points.
    const map = L.map(mapElRef.current, { center: [46.6, 2.4], zoom: 6, zoomControl: false, scrollWheelZoom: true });
    L.control.zoom({ position: "bottomright", zoomInTitle: "Agrandir", zoomOutTitle: "Réduire" }).addTo(map);
    // Fond de carte OpenStreetMap standard (osm.org) : rapide, fiable et jamais bloqué
    // par les bloqueurs de pub (contrairement aux CDN type cartocdn). Bien plus réactif
    // que les tuiles OpenStreetMap France (souvent lentes/limitées).
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "© <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a> contributors",
      maxZoom: 19,
    }).addTo(map);
    mapRef.current = map;
    setTimeout(() => map.invalidateSize(), 200);
    return () => { map.remove(); mapRef.current = null; };
  }, []);

  /* ---- regroupement des points (Supercluster) ----
     Avant le 20/11/2026 : leaflet.markercluster fabriquait UN marqueur Leaflet par association
     (jusqu'à 20 000 par département) puis les regroupait dans le navigateur : plusieurs
     secondes sur ordinateur, 20 s et plus sur téléphone, carte vide pendant ce temps.
     Supercluster range les points dans un index en une fraction de seconde ; à chaque
     déplacement on ne dessine QUE les paquets et points visibles (quelques centaines). */
  // Associations sans adresse précise : le serveur les pose au hasard à ~300 m du centre de
  // leur commune, pour qu'elles ne s'empilent pas. Dans une grande ville, ça faisait un
  // nuage de centaines de points illisible (La Roche-sur-Yon, 05/12/2026). On les ramène
  // toutes au même point, la moyenne de leurs positions : une seule pastille par commune.
  const centresApprox = useMemo(() => {
    const somme = new Map<string, [number, number, number]>();
    for (const p of points) {
      if (!p.approx) continue;
      const k = normCity(p.city ?? "") || "?";
      const s = somme.get(k) ?? [0, 0, 0];
      s[0] += p.lat; s[1] += p.lng; s[2] += 1;
      somme.set(k, s);
    }
    return new Map([...somme].map(([k, [la, ln, n]]) => [k, [ln / n, la / n] as [number, number]]));
  }, [points]);
  const positionAffichee = useCallback((p: GeoPoint): [number, number] =>
    (p.approx && centresApprox.get(normCity(p.city ?? "") || "?")) || [p.lng, p.lat], [centresApprox]);

  const index = useMemo(() => {
    const sc = new Supercluster<PinProps, CatCounts>({
      radius: 56,
      maxZoom: CLUSTER_MAX_ZOOM,
      // Compteurs PLATS par catégorie (un objet imbriqué serait partagé entre paquets :
      // Supercluster ne fait qu'une copie superficielle avant d'appeler reduce).
      map: (p) => { const o = emptyCounts(); o[p.cat] = 1; return o; },
      reduce: (acc, p) => { for (const k of CAT_IDS) acc[k] = (acc[k] ?? 0) + (p[k] ?? 0); },
    });
    sc.load(filteredPoints.map((p) => ({
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: positionAffichee(p) },
      properties: { id: p.id, name: p.name, city: p.city ?? "", cat: p.categoryId, approx: !!p.approx },
    })));
    return sc;
  }, [filteredPoints, positionAffichee]);

  // Dessine les paquets et les points visibles dans la vue actuelle.
  const render = useCallback((ev?: unknown) => {
    const map = mapRef.current;
    if (!map) return;
    const zoom = Math.round(map.getZoom());
    // Petit déplacement resté dans la marge déjà dessinée, même zoom, mêmes points : rien à
    // refaire (redessiner des centaines de marqueurs à chaque glissé saccade la carte).
    const deja = dessineRef.current;
    if (ev && deja && deja.index === index && deja.zoom === zoom && deja.bounds.contains(map.getBounds())) return;
    if (!layerRef.current) layerRef.current = L.layerGroup().addTo(map);
    const layer = layerRef.current;
    layer.clearLayers();
    const b = map.getBounds().pad(0.2); // une marge : pas de trou en bord d'écran pendant un glissé
    dessineRef.current = { bounds: b, zoom, index };
    if (ecarteRef.current && ecarteRef.current.zoom !== zoom) ecarteRef.current = null;
    const feats = index.getClusters([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], zoom);
    const seuls: { lat: number; lng: number; props: PinProps }[] = [];

    for (const f of feats) {
      const [lng, lat] = f.geometry.coordinates;
      const props = f.properties as Partial<ClusterProperties> & PinProps & CatCounts;

      if (props.cluster) {
        // Paquet : pastille colorée par la catégorie DOMINANTE, taille selon le nombre.
        let domId = ""; let max = -1;
        for (const k of CAT_IDS) if ((props[k] ?? 0) > max) { max = props[k] ?? 0; domId = k; }
        const color = domId ? catById(domId).color : "var(--ink-2)";
        const n = props.point_count ?? 0;
        const size = n < 10 ? 32 : n < 100 ? 40 : n < 1000 ? 48 : 56;
        const fs = n < 100 ? 13 : n < 1000 ? 12.5 : 11.5;
        const m = L.marker([lat, lng], {
          icon: L.divIcon({
            className: "",
            html: `<div class="confetti-cluster" style="--cat:${color};width:${size}px;height:${size}px;font-size:${fs}px">${n}</div>`,
            iconSize: [size, size], iconAnchor: [size / 2, size / 2],
          }),
        });
        const id = props.cluster_id as number;
        // Paquet déjà ouvert : ses associations sont dessinées en cercle à la place.
        if (ecarteRef.current?.id === id) {
          dessinerEcart(lat, lng, (index.getLeaves(id, ECART_MAX) as { properties: PinProps }[]).map((l) => l.properties));
          continue;
        }
        m.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          const z = index.getClusterExpansionZoom(id);
          if (z <= CLUSTER_MAX_ZOOM) { map.flyTo([lat, lng], z, { duration: 0.5 }); return; }
          // Associations au MÊME endroit : elles s'écartent en cercle, sur place.
          if (n <= ECART_MAX) { ecarteRef.current = { id, zoom }; render(); return; }
          listerIci(lat, lng, n, (index.getLeaves(id, LISTE_MAX) as { properties: PinProps }[]).map((l) => l.properties));
        });
        layer.addLayer(m);
        continue;
      }
      seuls.push({ lat, lng, props });
    }

    // Points seuls, rangés par position exacte : ceux qui partagent la même s'écartent.
    const parPosition = new Map<string, { lat: number; lng: number; props: PinProps }[]>();
    for (const pt of seuls) {
      const cle = `${pt.lat.toFixed(6)},${pt.lng.toFixed(6)}`;
      const g = parPosition.get(cle);
      if (g) g.push(pt); else parPosition.set(cle, [pt]);
    }
    for (const groupe of parPosition.values()) {
      if (groupe.length === 1) { layer.addLayer(epingle(groupe[0].lat, groupe[0].lng, groupe[0].props)); continue; }
      const { lat, lng } = groupe[0];
      const n = groupe.length;
      const cle = `${lat.toFixed(6)},${lng.toFixed(6)}`;
      if (n <= ECART_AUTO || ecarteRef.current?.id === cle) { dessinerEcart(lat, lng, groupe.map((g) => g.props)); continue; }
      // Groupe plus gros : une pastille, comme un paquet ; un clic l'ouvre (ou la liste).
      const parCat = new Map<string, number>();
      for (const g of groupe) parCat.set(g.props.cat, (parCat.get(g.props.cat) ?? 0) + 1);
      const dom = [...parCat].sort((a, b) => b[1] - a[1])[0][0];
      const size = n < 100 ? 40 : n < 1000 ? 48 : 56;
      const m = L.marker([lat, lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="confetti-cluster" style="--cat:${catById(dom).color};width:${size}px;height:${size}px;font-size:${n < 100 ? 13 : 12.5}px">${n}</div>`,
          iconSize: [size, size], iconAnchor: [size / 2, size / 2],
        }),
      });
      m.on("click", (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (n <= ECART_MAX) { ecarteRef.current = { id: cle, zoom }; render(); return; }
        listerIci(lat, lng, n, groupe.slice(0, LISTE_MAX).map((g) => g.props));
      });
      layer.addLayer(m);
    }

    // Cercle (spirale au-delà de 10) : chaque association reliée par un fil à leur position commune.
    function dessinerEcart(lat: number, lng: number, items: PinProps[]) {
      const centre = map!.latLngToLayerPoint([lat, lng]);
      // Petit point gris au centre : la vraie position commune.
      layer.addLayer(L.circleMarker([lat, lng], {
        radius: 3, color: "#fff", weight: 1.5, fillColor: "#6b7083", fillOpacity: 1, interactive: false,
      }));
      positionsEcartees(items.length).forEach(([dx, dy], i) => {
        const pos = map!.layerPointToLatLng(L.point(centre.x + dx, centre.y + dy));
        layer.addLayer(L.polyline([[lat, lng], pos], { color: "#6b7083", weight: 1.5, opacity: 0.55, interactive: false }));
        layer.addLayer(epingle(pos.lat, pos.lng, items[i]));
      });
    }

    // Liste cliquable des associations d'un même endroit (quand elles sont trop nombreuses).
    function listerIci(lat: number, lng: number, n: number, items: PinProps[]) {
      const approx = items.every((it) => it.approx);
      const titre = approx ? `${n} associations sans adresse précise${items[0]?.city ? ` · ${esc(items[0].city)}` : ""}` : `${n} associations ici`;
      const html = `<div class="cm-pop-inner"><div class="pp-cat">${titre}</div>` +
        items.map((it) => `<a href="#" class="pp-name" data-id="${it.id}" style="display:block;margin:4px 0">${esc(it.name)}</a>`).join("") +
        (n > items.length ? `<div class="pp-city">… et ${n - items.length} autres : filtrez par thème</div>` : "") + `</div>`;
      const pop = L.popup({ className: "cm-pop", maxHeight: 280, autoPan: true }).setLatLng([lat, lng]).setContent(html).openOn(map!);
      pop.getElement()?.addEventListener("click", (ev) => {
        const a = (ev.target as HTMLElement).closest("a[data-id]") as HTMLElement | null;
        if (!a) return;
        ev.preventDefault();
        map!.closePopup();
        void openById(a.dataset.id!);
      });
    }

    // Point seul : même pastille qu'avant, mini-fiche au survol, fiche complète au clic.
    function epingle(lat: number, lng: number, props: PinProps): L.Marker {
      const c = catById(props.cat);
      const marker = L.marker([lat, lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="confetti-pin" data-id="${props.id}" style="--cat:${c.color}"><span class="pin-dot"></span></div>`,
          iconSize: [30, 30], iconAnchor: [15, 15],
        }),
      });
      marker.on("mouseover", () => {
        if (!marker.getPopup()) {
          const popHtml =
            `<div class="cm-pop-inner" style="--cat:${c.color}">` +
            `<div class="pp-cat">${c.label}</div>` +
            `<div class="pp-name">${esc(props.name)}</div>` +
            `<div class="pp-city"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-6.3-7-11a7 7 0 0 1 14 0c0 4.7-7 11-7 11Z"/><circle cx="12" cy="10" r="2.5"/></svg>${esc(props.city)}</div>` +
            (props.approx ? `<div class="pp-city" style="opacity:.75">Position approximative</div>` : "") +
            `</div>`;
          marker.bindPopup(popHtml, { className: "cm-pop", closeButton: false, offset: [0, -6], autoPan: false });
        }
        marker.openPopup();
      });
      marker.on("mouseout", () => marker.closePopup());
      marker.on("click", () => void openById(props.id));
      return marker;
    }
  }, [index, openById]);

  // Redessine à chaque fin de déplacement ou de zoom, et quand l'index change (filtres).
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    render();
    // Un clic dans le vide referme le cercle ouvert (un changement de zoom aussi, dans render).
    const fermer = () => { if (ecarteRef.current !== null) { ecarteRef.current = null; render(); } };
    map.on("moveend", render);
    map.on("click", fermer);
    return () => { map.off("moveend", render); map.off("click", fermer); };
  }, [render]);

  // Cadre la carte sur le département DÈS que ses points arrivent (une seule fois, sauf si
  // on ouvre une asso précise depuis l'accueil) : avant, la carte restait sur la Vendée
  // jusqu'à la fin de la construction des marqueurs.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || didFitRef.current || initial.open || points.length === 0) return;
    didFitRef.current = true;
    // Cadre sur 96 % des points : quelques fiches mal géolocalisées (à l'autre bout de la
    // France) élargissaient le cadre à tout le pays (constaté sur le Loiret).
    const lats = points.map((p) => p.lat).sort((a, b) => a - b);
    const lngs = points.map((p) => p.lng).sort((a, b) => a - b);
    const q = (arr: number[], f: number) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(f * (arr.length - 1))))];
    map.fitBounds([[q(lats, 0.02), q(lngs, 0.02)], [q(lats, 0.98), q(lngs, 0.98)]], { padding: [40, 40], maxZoom: 12, animate: false });
  }, [points, initial.open]);

  /* ---- ouverture initiale (depuis la landing) ---- */
  // Si la page d'accueil a demandé d'ouvrir une asso précise, on le fait une seule fois,
  // une fois les points chargés. `didInitOpen` empêche de recommencer aux rendus suivants.
  const didInitOpen = useRef(false);
  useEffect(() => {
    if (didInitOpen.current || !initial.open || points.length === 0) return;
    didInitOpen.current = true;
    void openById(initial.open);
  }, [initial.open, points, openById]);

  // Active/désactive un filtre catégorie : on le retire s'il y est déjà, sinon on l'ajoute.
  const toggleCat = (id: string) => setCats((cs) => (cs.includes(id) ? cs.filter((x) => x !== id) : [...cs, id]));

  // Affichage de l'écran : en haut l'en-tête (logo, recherche, boutons),
  // puis la barre de filtres, puis la carte qui occupe tout le reste de la place.
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--bg)" }}>
      <header style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px 14px", padding: "12px clamp(16px, 3vw, 26px)", borderBottom: "1px solid var(--hairline)", flexShrink: 0, position: "relative", zIndex: 1300, background: "var(--bg)" }}>
        <Logo size={30} onClick={onHome} />
        {dept && (
          <span style={{ display: "inline-flex", alignItems: "center", height: 26, padding: "0 11px",
            borderRadius: "var(--radius-pill)", background: "var(--bg-soft)",
            border: "1.5px solid var(--hairline)", fontSize: 12.5, fontWeight: 800, flexShrink: 0 }}>
            {dept.nom}
          </span>
        )}
        <div style={{ flex: 1, maxWidth: 440 }}>
          <SearchBar size="sm" value={q} onChange={setQ} suggestions={suggestions}
            onPick={(s) => openById(s.id)} cities={cityMatches} onPickCity={zoomToCity}
            onSubmit={onSearchSubmit} />
        </div>
        {onPortal && (
          <button className="btn btn-ghost btn-sm" onClick={onPortal} style={{ marginLeft: "auto" }}>
            ← Territoires
          </button>
        )}
        <button className="btn btn-ghost btn-sm" onClick={onHome} style={{ marginLeft: onPortal ? 0 : "auto" }}>
          <Icon name="sparkle" size={15} stroke={2.2} /> Accueil
        </button>
      </header>

      <div className="cm-scroll" style={{ display: "flex", alignItems: "center", gap: 14, padding: "12px clamp(16px, 3vw, 26px)", borderBottom: "1px solid var(--hairline)", flexShrink: 0, overflowX: "auto" }}>
        <FilterBar active={cats} onToggle={toggleCat} onClear={() => setCats([])} />
        {/* Mots-clés actifs (chips) : chacun filtre la carte ; plusieurs = croisement (ET).
            La croix retire le mot. Le compteur = nb d'assos qui contiennent ce mot. */}
        {keywords.length > 0 && (
          <>
            <span style={{ width: 1, height: 22, background: "var(--hairline)", flexShrink: 0 }} />
            {keywords.map((w) => {
              const count = kwIds[w.toLowerCase()]?.length;
              return (
                <span key={w} style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0,
                  height: 34, padding: "0 7px 0 13px", borderRadius: "var(--radius-pill)",
                  background: "color-mix(in srgb, var(--accent) 12%, white)", color: "var(--accent)",
                  border: "1.5px solid color-mix(in srgb, var(--accent) 35%, white)",
                  fontFamily: "var(--font)", fontWeight: 700, fontSize: 13, letterSpacing: "-0.01em" }}>
                  {w}{count !== undefined ? ` · ${count}` : "…"}
                  <button onClick={() => removeKeyword(w)} aria-label={`Retirer ${w}`}
                    style={{ display: "grid", placeItems: "center", width: 19, height: 19, borderRadius: "50%",
                      border: 0, background: "color-mix(in srgb, var(--accent) 20%, white)", color: "var(--accent)", cursor: "pointer", flexShrink: 0 }}>
                    <Icon name="close" size={11} stroke={2.6} />
                  </button>
                </span>
              );
            })}
          </>
        )}
      </div>

      <div style={{ flex: 1, display: "flex", minHeight: 0, position: "relative" }}>
        <div style={{ flex: 1, position: "relative", minWidth: 0 }}>
          <div ref={mapElRef} style={{ position: "absolute", inset: 0 }} />
          {loading && (
            <div role="status" style={{ position: "absolute", left: "50%", top: 16, transform: "translateX(-50%)", zIndex: 1000,
              background: "var(--bg)", border: "1px solid var(--hairline)", borderRadius: "var(--radius-pill)",
              padding: "8px 16px", fontWeight: 700, fontSize: 13, boxShadow: "0 4px 14px rgba(0,0,0,.08)" }}>
              Chargement des associations…
            </div>
          )}
          <AssoSheet asso={openAsso} onClose={() => setOpenAsso(null)} />
        </div>
      </div>
    </div>
  );
}

