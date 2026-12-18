/**
 * Page /qui-sommes-nous (18/12/2026) : qui fait CarteAsso.
 *
 * Trois sections, chacune avec son logo et un lien vers son site : les deux soutiens
 * (Témonia et la FCF France, présentées avec leur accord) puis l'auteur du site.
 * Elle prend dans l'en-tête de l'accueil la place de « Vous êtes une mairie ? », qui
 * reste dans le pied de page.
 *
 * Logos : apps/web/public/soutiens/ (les mêmes que le bloc « Soutenu par » du pied de
 * page ; le « F. » est le favicon de flavienauvray.me).
 *
 * Comme legal.ts, la fonction ne renvoie que le CORPS ; SeoService.doc() ajoute le reste.
 */

type Section = {
  nom: string;
  role: string;
  // Présentation, puis la liste de ce que fait la structure (vide = pas de liste).
  texte: string;
  intro: string;
  points: string[];
  site: string;
  siteAffiche: string;
  logo: string;
  logoAlt: string;
  // Hauteur d'affichage du logo, en pixels (les fichiers n'ont pas le même cadrage).
  logoH: number;
};

// Textes écrits le 18/12/2026 d'après les sites des deux structures (temonia.fr, page
// d'accueil ; fetes-de-france.fr, « Notre vocation »). Témonia est une ONG, pas une
// association. À relire avec elles si leur présentation change.
const SECTIONS: Section[] = [
  {
    nom: "Témonia",
    role: "Soutien · ONG accréditée par l'UNESCO",
    texte:
      "Témonia est une ONG experte du patrimoine culturel immatériel : les savoir-faire, les fêtes, " +
      "les musiques, les récits et les pratiques que les communautés se transmettent et font vivre " +
      "aujourd'hui. Accréditée par l'UNESCO, elle exerce des fonctions consultatives auprès du Comité " +
      "intergouvernemental de la Convention pour la sauvegarde de ce patrimoine.",
    intro: "Son travail s'organise en quatre pôles :",
    points: [
      "<strong>Recherche et inventaire</strong> : ses chercheurs et ethnographes inventorient le patrimoine immatériel d'un territoire ou d'une communauté ;",
      "<strong>Ingénierie et conseil</strong> : elle aide les collectivités et les porteurs de projets à faire de ce patrimoine un levier de développement ;",
      "<strong>Médiation culturelle</strong> : expositions, festivals, conférences et circuits de découverte, pour tous les publics ;",
      "<strong>Ethnodoc</strong>, son centre de ressources : des archives ouvertes aux acteurs culturels et des supports pour transmettre la mémoire collective.",
    ],
    site: "https://temonia.fr",
    siteAffiche: "temonia.fr",
    logo: "/soutiens/temonia.svg?v=1",
    logoAlt: "Logo de Témonia",
    logoH: 57,
  },
  {
    nom: "FCF France",
    role: "Soutien · Festivals, Carnavals et Fêtes de France",
    texte:
      "Créée en 1967 par des villes de carnaval comme Amiens, Nantes ou Vichy, la FCF France est le " +
      "mouvement national des comités des fêtes, des festivals et des carnavals. Avec ses fédérations " +
      "régionales et départementales, elle accompagne les centaines de milliers de bénévoles qui font " +
      "vivre la fête dans les villes et les villages.",
    intro: "Auprès de ses associations adhérentes, elle :",
    points: [
      "<strong>informe</strong> sur les obligations et les nouvelles règles qui touchent les manifestations ;",
      "<strong>forme</strong> les dirigeants : responsabilité, sécurité, fiscalité, gestion, droits d'auteur ;",
      "<strong>conseille et défend</strong>, avec un service juridique et des avocats quand la responsabilité d'un organisateur est mise en cause ;",
      "<strong>négocie</strong> pour elles, notamment avec la Sacem, et les représente auprès des pouvoirs publics ;",
      "<strong>fait reconnaître</strong> la fête comme une part de la culture populaire et du patrimoine immatériel.",
    ],
    site: "https://www.fetes-de-france.fr",
    siteAffiche: "fetes-de-france.fr",
    logo: "/soutiens/fcf-france.png?v=2",
    logoAlt: "Logo de la FCF France — Festivals, Carnavals et Fêtes de France",
    logoH: 100,
  },
  {
    nom: "Flavien Auvray",
    role: "Créateur du site",
    texte:
      "Développeur web indépendant en Vendée, Flavien Auvray a conçu CarteAsso et le fait vivre " +
      "bénévolement : import des registres, carte, vérification des sites et des réseaux des associations.",
    intro: "",
    points: [],
    site: "https://flavienauvray.me/",
    siteAffiche: "flavienauvray.me",
    logo: "/soutiens/flavien-auvray.svg?v=1",
    logoAlt: "Logo de Flavien Auvray",
    logoH: 64,
  },
];

/** Style propre à la page (passé dans <head> par doc()). */
export const QUI_STYLE = `<style>
.qui{display:grid;gap:16px;margin-top:8px}
.qui section{display:grid;grid-template-columns:150px 1fr;gap:24px;align-items:start;border:1px solid var(--line);border-radius:16px;padding:22px 24px;background:var(--soft)}
.qui .logo-s{display:flex;align-items:center;justify-content:center;min-height:100px}
.qui .logo-s img{display:block;width:auto;max-width:150px}
.qui h2{margin:0 0 2px}
.qui .role{font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);margin:0 0 8px}
.qui p.t{margin:0 0 12px}
.qui p.i{margin:0 0 4px}
.qui ul{margin:0 0 14px;padding-left:20px}
.qui li{margin:3px 0}
.qui li strong{font-weight:600;color:var(--ink)}
.qui a.site{color:var(--ink);font-weight:600;text-decoration:none;border-bottom:2px solid var(--accent)}
@media(max-width:560px){.qui section{grid-template-columns:1fr;gap:14px;padding:20px}.qui .logo-s{min-height:0}}
</style>`;

export function quiBody(esc: (s: string) => string): string {
  const sections = SECTIONS.map((s) => `<section>
<div class="logo-s"><a href="${s.site}" rel="noopener"><img src="${s.logo}" alt="${esc(s.logoAlt)}" style="height:${s.logoH}px"></a></div>
<div>
<h2>${esc(s.nom)}</h2>
<p class="role">${esc(s.role)}</p>
<p class="t">${esc(s.texte)}</p>
${s.points.length ? `<p class="i">${esc(s.intro)}</p>\n<ul>${s.points.map((p) => `<li>${p}</li>`).join("")}</ul>\n` : ""}<a class="site" href="${s.site}" rel="noopener">${esc(s.siteAffiche)} →</a>
</div>
</section>`).join("\n");
  return `<h1>Qui sommes-nous ?</h1>
<p class="lead">CarteAsso est une carte gratuite de toutes les associations de France, faite à partir des registres officiels et mise à jour chaque mois. Le projet est bénévole, sans publicité, et son code est ouvert.</p>
<div class="qui">
${sections}
</div>`;
}
