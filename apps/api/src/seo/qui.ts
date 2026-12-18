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
  texte: string;
  site: string;
  siteAffiche: string;
  logo: string;
  logoAlt: string;
  // Hauteur d'affichage du logo, en pixels (les fichiers n'ont pas le même cadrage).
  logoH: number;
};

const SECTIONS: Section[] = [
  {
    nom: "Témonia",
    role: "Soutien",
    texte:
      "Témonia est une association qui fait vivre le patrimoine culturel immatériel : les savoir-faire, " +
      "les fêtes et les traditions transmises d'une génération à l'autre. Elle soutient CarteAsso.",
    site: "https://temonia.fr",
    siteAffiche: "temonia.fr",
    logo: "/soutiens/temonia.svg?v=1",
    logoAlt: "Logo de Témonia",
    logoH: 57,
  },
  {
    nom: "FCF France",
    role: "Soutien",
    texte:
      "La Fédération des Festivals, Carnavals et Fêtes de France rassemble des comités des fêtes, " +
      "des festivals et des carnavals dans toute la France. Elle soutient CarteAsso.",
    site: "https://www.fetes-de-france.fr",
    siteAffiche: "fetes-de-france.fr",
    logo: "/soutiens/fcf-france.png?v=1",
    logoAlt: "Logo de la FCF France — Festivals, Carnavals et Fêtes de France",
    logoH: 90,
  },
  {
    nom: "Flavien Auvray",
    role: "Créateur du site",
    texte:
      "Développeur web indépendant en Vendée, Flavien Auvray a conçu CarteAsso et le fait vivre " +
      "bénévolement : import des registres, carte, vérification des sites et des réseaux des associations.",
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
.qui section{display:grid;grid-template-columns:150px 1fr;gap:24px;align-items:center;border:1px solid var(--line);border-radius:16px;padding:22px 24px;background:var(--soft)}
.qui .logo-s{display:flex;align-items:center;justify-content:center;min-height:90px}
.qui .logo-s img{display:block;width:auto;max-width:150px}
.qui h2{margin:0 0 2px}
.qui .role{font-size:12px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);margin:0 0 8px}
.qui p.t{margin:0 0 12px}
.qui a.site{color:var(--ink);font-weight:700;text-decoration:none;border-bottom:2px solid var(--accent)}
@media(max-width:560px){.qui section{grid-template-columns:1fr;text-align:center;gap:14px;padding:20px}}
</style>`;

export function quiBody(esc: (s: string) => string): string {
  const sections = SECTIONS.map((s) => `<section>
<div class="logo-s"><a href="${s.site}" rel="noopener"><img src="${s.logo}" alt="${esc(s.logoAlt)}" style="height:${s.logoH}px"></a></div>
<div>
<h2>${esc(s.nom)}</h2>
<p class="role">${esc(s.role)}</p>
<p class="t">${esc(s.texte)}</p>
<a class="site" href="${s.site}" rel="noopener">${esc(s.siteAffiche)} →</a>
</div>
</section>`).join("\n");
  return `<h1>Qui sommes-nous ?</h1>
<p class="lead">CarteAsso est une carte gratuite de toutes les associations de France, faite à partir des registres officiels et mise à jour chaque mois. Le projet est bénévole, sans publicité, et son code est ouvert.</p>
<div class="qui">
${sections}
</div>`;
}
