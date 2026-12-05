/*
 * Carte des associations d'une page commune (/vendee/challans…) et de l'iframe des
 * mairies (/embed/…). Ces pages sont du HTML produit par l'API (apps/api/src/seo/
 * seo.service.ts) ; ce script remplit le bloc #carte-commune :
 *   1. il attend que le bloc soit (presque) visible, pour ne rien charger de lourd tant
 *      que le visiteur lit le haut de la page (et ne pas ralentir l'affichage pour Google) ;
 *   2. il charge alors Leaflet et Supercluster (servis par CarteAsso, /vendor/) et les
 *      points de la commune (/api/seo/points/<dept>/<commune>) ;
 *   3. il dessine la MÊME carte que la carte interactive (apps/web/src/screens/MapView.tsx,
 *      05/12/2026 : avant, de simples ronds colorés) : fond grisé, épingles, paquets
 *      colorés par domaine dominant, et la rosace qui écarte les associations posées au
 *      même endroit. Un clic sur une épingle ouvre la fiche de l'association.
 * Pas de cookie, pas de service tiers en dehors des fonds de carte OpenStreetMap.
 */
(function () {
  "use strict";
  var bloc = document.getElementById("carte-commune");
  if (!bloc) return;
  var VENDOR = "/vendor/";
  // Dans l'iframe des mairies (data-cible="_blank"), les fiches s'ouvrent sur CarteAsso
  // dans un nouvel onglet, au lieu de remplacer la carte dans le cadre de leur site.
  var CIBLE = bloc.getAttribute("data-cible");
  var ORIGINE = CIBLE ? "https://carteasso.fr" : "";
  var VILLE = bloc.getAttribute("data-ville") || "";
  // Domaines : mêmes couleurs que la carte interactive (packages/shared/src/categories.ts).
  var DOMAINES = {
    eco: ["Écologie", "#00d68f"], cult: ["Culture", "#ff2d78"], sport: ["Sport", "#ffc300"],
    social: ["Vie locale", "#2b59ff"], soli: ["Solidarité", "#ff5c35"], edu: ["Éducation", "#7b3ff2"],
    patri: ["Patrimoine", "#B07A1C"],
  };
  var IDS = Object.keys(DOMAINES);
  function domaine(id) { return DOMAINES[id] || ["Association", "#6b7280"]; }
  // Réglages repris de MapView.tsx : regroupement jusqu'au zoom 16 ; associations au même
  // endroit écartées en rosace (seules jusqu'à 8, d'un clic jusqu'à 20), listées au-delà.
  var ZOOM_PAQUETS = 16, ECART_MAX = 20, ECART_AUTO = 8;

  function echec() {
    bloc.innerHTML = "";
    var p = document.createElement("p");
    p.className = "lead";
    p.textContent = "La carte n'a pas pu se charger. ";
    var a = document.createElement("a");
    a.href = ORIGINE + "/";
    a.textContent = "Ouvrir la carte interactive";
    p.appendChild(a);
    bloc.appendChild(p);
  }

  function feuille(href) {
    var css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = href;
    document.head.appendChild(css);
  }
  function script(src, suite) {
    var js = document.createElement("script");
    js.src = src;
    js.onload = suite;
    js.onerror = echec;
    document.head.appendChild(js);
  }
  function chargerBibliotheques(suite) {
    feuille(VENDOR + "leaflet-1.9.4/leaflet.css");
    feuille("/carte-commune.css?v=1");
    var apresLeaflet = function () { window.Supercluster ? suite() : script(VENDOR + "supercluster-9.1.0/supercluster.min.js", suite); };
    window.L ? apresLeaflet() : script(VENDOR + "leaflet-1.9.4/leaflet.js", apresLeaflet);
  }

  /** Échappe le texte inséré dans le HTML des marqueurs (noms venus du registre). */
  function esc(t) {
    return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }
  function urlFiche(id) { return ORIGINE + "/association/" + encodeURIComponent(id); }
  function ouvrirFiche(id) {
    if (CIBLE) window.open(urlFiche(id), CIBLE, "noopener");
    else window.location.href = urlFiche(id);
  }

  // Valeur au rang f (0 à 1) d'une liste triée : sert à cadrer la carte sans se laisser
  // tirer par quelques adresses mal géolocalisées (même règle que la carte interactive).
  function quantile(liste, f) {
    return liste[Math.min(liste.length - 1, Math.max(0, Math.round(f * (liste.length - 1))))];
  }

  /** Positions (en pixels autour de 0,0) des points écartés : un cercle jusqu'à 10,
   *  une spirale au-delà (copie de positionsEcartees, MapView.tsx). */
  function positionsEcartees(n) {
    var res = [], i;
    if (n <= 10) {
      var r = Math.max(30, (n * 34) / (2 * Math.PI));
      for (i = 0; i < n; i++) {
        var a = (2 * Math.PI * i) / n - Math.PI / 2;
        res.push([r * Math.cos(a), r * Math.sin(a)]);
      }
      return res;
    }
    var longueur = 26, angle = 0;
    for (i = 0; i < n; i++) {
      angle += 32 / longueur + i * 0.0005;
      res.push([longueur * Math.cos(angle), longueur * Math.sin(angle)]);
      longueur += (6 * 2 * Math.PI) / angle;
    }
    return res;
  }

  function dessiner(points) {
    bloc.innerHTML = "";
    var L = window.L;
    var mobile = L.Browser.mobile;
    // Sur téléphone, un doigt fait défiler la PAGE (pas la carte) ; on zoome à deux doigts.
    var carte = L.map(bloc, { scrollWheelZoom: false, dragging: !mobile, tap: !mobile, zoomControl: false });
    L.control.zoom({ position: "bottomright", zoomInTitle: "Agrandir", zoomOutTitle: "Réduire" }).addTo(carte);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "© <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a>",
    }).addTo(carte);
    // La molette ne zoome qu'après un clic sur la carte (sinon elle capture le défilement).
    carte.once("click", function () { carte.scrollWheelZoom.enable(); });

    var lat0 = parseFloat(bloc.getAttribute("data-lat"));
    var lon0 = parseFloat(bloc.getAttribute("data-lon"));
    if (!points.length) {
      if (!isNaN(lat0) && !isNaN(lon0)) carte.setView([lat0, lon0], 13);
      return;
    }
    var lats = points.map(function (p) { return p[0]; }).sort(function (a, b) { return a - b; });
    var lons = points.map(function (p) { return p[1]; }).sort(function (a, b) { return a - b; });
    carte.fitBounds([[quantile(lats, 0.02), quantile(lons, 0.02)], [quantile(lats, 0.98), quantile(lons, 0.98)]],
      { padding: [24, 24], maxZoom: 16 });

    // Index des paquets : un compteur PLAT par domaine, pour colorer chaque paquet par
    // son domaine dominant (même réglage que la carte interactive).
    var index = new window.Supercluster({
      radius: 56, maxZoom: ZOOM_PAQUETS,
      map: function (p) { var o = {}; IDS.forEach(function (k) { o[k] = 0; }); o[p.cat] = 1; return o; },
      reduce: function (acc, p) { IDS.forEach(function (k) { acc[k] = (acc[k] || 0) + (p[k] || 0); }); },
    });
    index.load(points.map(function (p) {
      return { type: "Feature", geometry: { type: "Point", coordinates: [p[1], p[0]] },
        properties: { id: p[2], name: p[3], cat: p[4], approx: p[5] === 1 } };
    }));

    var calque = L.layerGroup().addTo(carte);
    var ecarte = null; // paquet ou groupe ouvert en rosace : { id, zoom }

    function epingle(lat, lng, props) {
      var d = domaine(props.cat);
      var m = L.marker([lat, lng], {
        title: props.name,
        icon: L.divIcon({
          className: "",
          html: '<div class="cc-pin" style="--cat:' + d[1] + '"><span class="cc-dot"></span></div>',
          iconSize: [30, 30], iconAnchor: [15, 15],
        }),
      });
      m.bindPopup(
        '<div class="cc-bulle-in" style="--cat:' + d[1] + '">' +
        '<div class="cc-cat">' + esc(d[0]) + "</div>" +
        '<div class="cc-nom">' + esc(props.name) + "</div>" +
        (VILLE ? '<div class="cc-ville">' + esc(VILLE) + "</div>" : "") +
        (props.approx ? '<div class="cc-ville">Position approximative</div>' : "") +
        "</div>",
        { className: "cc-bulle", closeButton: false, offset: [0, -6], autoPan: false });
      if (!mobile) {
        m.on("mouseover", function () { m.openPopup(); });
        m.on("mouseout", function () { m.closePopup(); });
      }
      m.on("click", function () { ouvrirFiche(props.id); });
      return m;
    }

    function pastille(lat, lng, n, cat, auClic) {
      var taille = n < 10 ? 32 : n < 100 ? 40 : n < 1000 ? 48 : 56;
      var m = L.marker([lat, lng], {
        title: n + " associations",
        icon: L.divIcon({
          className: "",
          html: '<div class="cc-paquet" style="--cat:' + domaine(cat)[1] + ";width:" + taille + "px;height:" + taille +
            "px;font-size:" + (n < 100 ? 13 : 12.5) + 'px">' + n + "</div>",
          iconSize: [taille, taille], iconAnchor: [taille / 2, taille / 2],
        }),
      });
      m.on("click", function (ev) { L.DomEvent.stopPropagation(ev); auClic(); });
      return m;
    }

    // Rosace : chaque association reliée par un fil à leur position commune.
    function dessinerEcart(lat, lng, items) {
      var centre = carte.latLngToLayerPoint([lat, lng]);
      calque.addLayer(L.circleMarker([lat, lng], {
        radius: 3, color: "#fff", weight: 1.5, fillColor: "#6b7083", fillOpacity: 1, interactive: false,
      }));
      positionsEcartees(items.length).forEach(function (dxy, i) {
        var pos = carte.layerPointToLatLng(L.point(centre.x + dxy[0], centre.y + dxy[1]));
        calque.addLayer(L.polyline([[lat, lng], pos], { color: "#6b7083", weight: 1.5, opacity: 0.55, interactive: false }));
        calque.addLayer(epingle(pos.lat, pos.lng, items[i]));
      });
    }

    // Trop d'associations au même endroit pour une rosace : une bulle qui les liste.
    function listerIci(lat, lng, items) {
      var approx = items.every(function (it) { return it.approx; });
      var titre = approx
        ? items.length + " associations sans adresse précise"
        : items.length + " associations ici";
      var html = '<div class="cc-bulle-in" style="--cat:#15151b"><div class="cc-cat">' + esc(titre) + "</div>" +
        items.map(function (it) {
          return '<a class="cc-nom" href="' + esc(urlFiche(it.id)) + '"' +
            (CIBLE ? ' target="' + esc(CIBLE) + '" rel="noopener"' : "") + ">" + esc(it.name) + "</a>";
        }).join("") + "</div>";
      L.popup({ className: "cc-bulle", maxHeight: 260, autoPan: true }).setLatLng([lat, lng]).setContent(html).openOn(carte);
    }

    function dominant(compteurs) {
      var dom = "", max = -1;
      IDS.forEach(function (k) { if ((compteurs[k] || 0) > max) { max = compteurs[k] || 0; dom = k; } });
      return dom;
    }

    function rendre() {
      calque.clearLayers();
      var zoom = Math.round(carte.getZoom());
      if (ecarte && ecarte.zoom !== zoom) ecarte = null;
      var b = carte.getBounds().pad(0.2);
      var seuls = [];
      index.getClusters([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], zoom).forEach(function (f) {
        var lng = f.geometry.coordinates[0], lat = f.geometry.coordinates[1], p = f.properties;
        if (!p.cluster) { seuls.push({ lat: lat, lng: lng, props: p }); return; }
        var id = p.cluster_id, n = p.point_count;
        var feuilles = function (max) { return index.getLeaves(id, max).map(function (l) { return l.properties; }); };
        if (ecarte && ecarte.id === id) { dessinerEcart(lat, lng, feuilles(ECART_MAX)); return; }
        calque.addLayer(pastille(lat, lng, n, dominant(p), function () {
          var z = index.getClusterExpansionZoom(id);
          if (z <= ZOOM_PAQUETS) { carte.flyTo([lat, lng], z, { duration: 0.5 }); return; }
          if (n <= ECART_MAX) { ecarte = { id: id, zoom: zoom }; rendre(); return; }
          listerIci(lat, lng, feuilles(300));
        }));
      });

      // Points seuls, rangés par position exacte : ceux qui partagent la même s'écartent.
      var parPosition = {};
      seuls.forEach(function (pt) {
        var cle = pt.lat.toFixed(6) + "," + pt.lng.toFixed(6);
        (parPosition[cle] = parPosition[cle] || []).push(pt);
      });
      Object.keys(parPosition).forEach(function (cle) {
        var g = parPosition[cle], lat = g[0].lat, lng = g[0].lng, n = g.length;
        var items = g.map(function (x) { return x.props; });
        if (n === 1) { calque.addLayer(epingle(lat, lng, items[0])); return; }
        if (n <= ECART_AUTO || (ecarte && ecarte.id === cle)) { dessinerEcart(lat, lng, items); return; }
        var compteurs = {};
        items.forEach(function (it) { compteurs[it.cat] = (compteurs[it.cat] || 0) + 1; });
        calque.addLayer(pastille(lat, lng, n, dominant(compteurs), function () {
          if (n <= ECART_MAX) { ecarte = { id: cle, zoom: zoom }; rendre(); return; }
          listerIci(lat, lng, items);
        }));
      });
    }

    carte.on("moveend", rendre);
    // Un clic ailleurs sur la carte referme la rosace.
    carte.on("click", function () { if (ecarte) { ecarte = null; rendre(); } });
    rendre();
  }

  function demarrer() {
    chargerBibliotheques(function () {
      fetch(bloc.getAttribute("data-points"), { headers: { Accept: "application/json" } })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
        .then(function (d) { dessiner((d && d.points) || []); })
        .catch(echec);
    });
  }

  if ("IntersectionObserver" in window) {
    var obs = new IntersectionObserver(function (entrees) {
      if (entrees.some(function (e) { return e.isIntersecting; })) { obs.disconnect(); demarrer(); }
    }, { rootMargin: "300px" });
    obs.observe(bloc);
  } else {
    demarrer();
  }
})();
