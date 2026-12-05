/*
 * Carte des associations d'une page commune (/vendee/challans…), ajoutée le 03/12/2026.
 * Ces pages sont du HTML produit par l'API (voir apps/api/src/seo/seo.service.ts) ; ce
 * script remplit le bloc #carte-commune :
 *   1. il attend que le bloc soit (presque) visible, pour ne rien charger de lourd tant
 *      que le visiteur lit le haut de la page (et ne pas ralentir l'affichage pour Google) ;
 *   2. il charge alors Leaflet (servi par CarteAsso, /vendor/leaflet-1.9.4/) et les
 *      points de la commune (/api/seo/points/<dept>/<commune>) ;
 *   3. il place un point coloré par association ; plusieurs associations à la même
 *      adresse partagent un point, dont la bulle les liste toutes.
 * Pas de cookie, pas de service tiers en dehors des fonds de carte OpenStreetMap.
 */
(function () {
  "use strict";
  var bloc = document.getElementById("carte-commune");
  if (!bloc) return;
  var LEAFLET = "/vendor/leaflet-1.9.4/";
  // Dans l'iframe des mairies (data-cible="_blank"), les fiches s'ouvrent sur CarteAsso
  // dans un nouvel onglet, au lieu de remplacer la carte dans le cadre de leur site.
  var CIBLE = bloc.getAttribute("data-cible");
  var ORIGINE = CIBLE ? "https://carteasso.fr" : "";
  // Couleurs des domaines (les mêmes que la carte interactive, packages/shared/src/categories.ts).
  var COULEUR = { eco: "#00d68f", cult: "#ff2d78", sport: "#ffc300", social: "#2b59ff", soli: "#ff5c35", edu: "#7b3ff2", patri: "#B07A1C" };
  var DOMAINE = { eco: "Écologie", cult: "Culture", sport: "Sport", social: "Vie locale", soli: "Solidarité", edu: "Éducation", patri: "Patrimoine" };

  function echec() {
    bloc.innerHTML = "";
    var p = document.createElement("p");
    p.className = "lead";
    p.textContent = "La carte n'a pas pu se charger. ";
    var a = document.createElement("a");
    a.href = "/";
    a.textContent = "Ouvrir la carte interactive";
    p.appendChild(a);
    bloc.appendChild(p);
  }

  function chargerLeaflet(suite) {
    if (window.L) return suite();
    var css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = LEAFLET + "leaflet.css";
    document.head.appendChild(css);
    var js = document.createElement("script");
    js.src = LEAFLET + "leaflet.js";
    js.onload = suite;
    js.onerror = echec;
    document.head.appendChild(js);
  }

  // Valeur au rang f (0 à 1) d'une liste triée : sert à cadrer la carte sans se laisser
  // tirer par quelques adresses mal géolocalisées (même règle que la carte interactive).
  function quantile(liste, f) {
    return liste[Math.min(liste.length - 1, Math.max(0, Math.round(f * (liste.length - 1))))];
  }

  function bulle(groupe) {
    var div = document.createElement("div");
    groupe.slice(0, 25).forEach(function (p) {
      var ligne = document.createElement("div");
      ligne.style.margin = "2px 0";
      var a = document.createElement("a");
      a.href = ORIGINE + "/association/" + p[2];
      if (CIBLE) { a.target = CIBLE; a.rel = "noopener"; }
      a.textContent = p[3];
      a.style.fontWeight = "600";
      ligne.appendChild(a);
      var dom = document.createElement("span");
      dom.textContent = " · " + (DOMAINE[p[4]] || "Association");
      dom.style.color = "#6b7280";
      ligne.appendChild(dom);
      div.appendChild(ligne);
    });
    if (groupe.length > 25) {
      var plus = document.createElement("div");
      plus.textContent = "… et " + (groupe.length - 25) + " autres à cette adresse";
      plus.style.color = "#6b7280";
      div.appendChild(plus);
    }
    return div;
  }

  function dessiner(points) {
    bloc.innerHTML = "";
    var L = window.L;
    var mobile = L.Browser.mobile;
    // Sur téléphone, un doigt fait défiler la PAGE (pas la carte) ; on zoome à deux doigts.
    var carte = L.map(bloc, { preferCanvas: true, scrollWheelZoom: false, dragging: !mobile, tap: !mobile });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "© <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a>",
    }).addTo(carte);
    // La molette ne zoome qu'après un clic sur la carte (sinon elle capture le défilement).
    carte.once("click", function () { carte.scrollWheelZoom.enable(); });

    var lat = parseFloat(bloc.getAttribute("data-lat"));
    var lon = parseFloat(bloc.getAttribute("data-lon"));
    if (!points.length) {
      if (!isNaN(lat) && !isNaN(lon)) carte.setView([lat, lon], 13);
      return;
    }
    var lats = points.map(function (p) { return p[0]; }).sort(function (a, b) { return a - b; });
    var lons = points.map(function (p) { return p[1]; }).sort(function (a, b) { return a - b; });
    carte.fitBounds([[quantile(lats, 0.02), quantile(lons, 0.02)], [quantile(lats, 0.98), quantile(lons, 0.98)]],
      { padding: [24, 24], maxZoom: 16 });

    var groupes = {};
    points.forEach(function (p) {
      var cle = p[0] + "," + p[1];
      (groupes[cle] = groupes[cle] || []).push(p);
    });
    Object.keys(groupes).forEach(function (cle) {
      var g = groupes[cle];
      L.circleMarker([g[0][0], g[0][1]], {
        radius: g.length > 1 ? Math.min(12, 6 + Math.log2(g.length) * 1.5) : 6,
        weight: 1.5,
        color: "#ffffff",
        fillColor: COULEUR[g[0][4]] || "#6b7280",
        fillOpacity: 0.9,
      }).bindPopup(function () { return bulle(g); }, { maxWidth: 280 }).addTo(carte);
    });
  }

  function demarrer() {
    chargerLeaflet(function () {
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
