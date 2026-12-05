/**
 * AssoSheet — le panneau de détail d'une association qui glisse depuis la droite
 * quand on clique sur une carte. Il montre tout : nom, lieu, description, contact,
 * réseaux sociaux, score de qualité de la fiche et agenda des événements à venir.
 * Ce fichier contient aussi plusieurs petits composants d'affichage réutilisés à l'intérieur.
 */
import React, { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { Association } from "../lib/api";
import { actionOf, api } from "../lib/api";
import { catById } from "../lib/categories";
import { Icon, type IconName } from "./Icon";
import { CatBadge } from "./CatBadge";

// Style commun des petits titres de section ("À propos", "Contact"...).
const sheetH: CSSProperties = {
  fontSize: 12, fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase",
  color: "var(--muted)", margin: "0 0 12px",
};

// Une ligne d'information avec une icône à gauche (ex : site web, e-mail, téléphone).
// Si on lui donne un `href`, la ligne devient un lien cliquable.
function SheetRow({ icon, children, href }: { icon: IconName; children: ReactNode; href?: string }) {
  const inner = (
    <span style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 0", borderBottom: "1px solid var(--hairline-2)" }}>
      <span style={{ display: "grid", placeItems: "center", width: 36, height: 36, borderRadius: 11, background: "var(--bg-sunk)", color: "var(--ink-2)", flexShrink: 0 }}>
        <Icon name={icon} size={17} stroke={2} />
      </span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 600, color: "var(--ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {children}
      </span>
      {href && <span style={{ color: "var(--muted)", display: "flex" }}><Icon name="arrowUpRight" size={16} stroke={2.2} /></span>}
    </span>
  );
  return href ? (
    <a href={href} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none", display: "block" }}>{inner}</a>
  ) : inner;
}

// Un bouton vers un réseau social (Facebook, Instagram, HelloAsso).
function SocialBtn({ icon, label, href }: { icon: IconName; label: string; href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" style={{ flex: 1, minWidth: 130, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8, height: 44, borderRadius: 13, border: "1.5px solid var(--hairline)", background: "var(--bg)", cursor: "pointer", fontFamily: "var(--font)", fontWeight: 700, fontSize: 13.5, color: "var(--ink)", textDecoration: "none" }}>
      <Icon name={icon} size={18} stroke={2} />
      {label}
    </a>
  );
}

// Table de correspondance : pour chaque réseau social connu, quelle icône et quel libellé utiliser.
const SOCIAL_META: Record<string, { icon: IconName; label: string }> = {
  facebook: { icon: "facebook", label: "Facebook" },
  instagram: { icon: "insta", label: "Instagram" },
  helloasso: { icon: "heart", label: "HelloAsso" },
};

// Rend une URL plus jolie pour l'affichage : enlève "https://", "www." et le "/" final.
function prettyUrl(u: string): string {
  return u.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "");
}

// Couleur et libellé selon le "niveau" de qualité de la fiche (A = très bien ... D = à enrichir).
const TIER_COLOR: Record<string, string> = { A: "#00b87a", B: "#2b7fff", C: "#f5a623", D: "#9ca3af" };
const TIER_LABEL: Record<string, string> = { A: "Excellente", B: "Bonne", C: "Correcte", D: "À enrichir" };

// Pastille affichant la qualité de la fiche (note /100 + lettre). Le détail apparaît au survol (title).
function QualityBadge({ score, tier }: { score: number; tier: string }) {
  const color = TIER_COLOR[tier] ?? "#9ca3af";
  return (
    <span
      title={`Qualité de la fiche : ${TIER_LABEL[tier] ?? ""} (${score}/100). Score calculé : liens vérifiés, disponibilité, fraîcheur, agenda.`}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, height: 26, padding: "0 11px 0 9px",
        borderRadius: "var(--radius-pill)", background: `color-mix(in srgb, ${color} 14%, white)`,
        border: `1.5px solid color-mix(in srgb, ${color} 45%, white)`,
        fontSize: 12, fontWeight: 800, color, letterSpacing: "-0.01em", whiteSpace: "nowrap",
      }}
    >
      <span style={{ display: "grid", placeItems: "center", width: 17, height: 17, borderRadius: "50%", background: color, color: "#fff", fontSize: 10.5, fontWeight: 800 }}>{tier}</span>
      Qualité {score}
    </span>
  );
}

// Forme d'un événement de l'agenda (provient d'OpenAgenda). Tous les champs sont optionnels.
interface EventItem {
  title?: string | null; start?: string | null; dateLabel?: string | null;
  city?: string | null; place?: string | null; url?: string | null; matchedAsso?: boolean;
}

// Une ligne d'agenda : date, titre et lieu de l'événement.
// Si une date brute est fournie sans libellé, on la met au format français lisible.
function EventCard({ ev, color }: { ev: EventItem; color: string }) {
  const body = (
    <span style={{ display: "flex", gap: 12, padding: "12px 0", borderBottom: "1px solid var(--hairline-2)" }}>
      <span style={{ flexShrink: 0, width: 42, textAlign: "center", color }}>
        <Icon name="calendar" size={20} stroke={2.1} />
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 12, fontWeight: 800, color, letterSpacing: "-0.01em", marginBottom: 2 }}>
          {ev.dateLabel || (ev.start ? new Date(ev.start).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" }) : "")}
        </span>
        <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: "var(--ink)", lineHeight: 1.3 }}>{ev.title}</span>
        {(ev.place || ev.city) && (
          <span style={{ display: "block", fontSize: 12.5, color: "var(--muted)", fontWeight: 600, marginTop: 2 }}>
            {[ev.place, ev.city].filter(Boolean).join(" · ")}
          </span>
        )}
      </span>
      {ev.url && <span style={{ color: "var(--muted)", display: "flex", alignItems: "center" }}><Icon name="arrowUpRight" size={16} stroke={2.2} /></span>}
    </span>
  );
  return ev.url
    ? <a href={ev.url} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none", display: "block" }}>{body}</a>
    : body;
}

// Composant principal du panneau de détail.
// `asso` vaut null quand aucune asso n'est sélectionnée (le panneau est alors caché/glissé hors écran).
// « Un lien n'est pas le bon ? » : sous les liens de la fiche, le visiteur désigne le
// lien faux ; l'administrateur reçoit un mail à chaque signalement (05/12/2026).
function SignalerLien({ assoId, liens }: { assoId: string; liens: Array<[string, string]> }) {
  const [ouvert, setOuvert] = useState(false);
  const [etat, setEtat] = useState<Record<string, "envoi" | "ok" | "erreur">>({});
  if (liens.length === 0) return null;
  const petit: React.CSSProperties = { background: "none", border: 0, padding: 0, cursor: "pointer", fontFamily: "var(--font)", fontSize: 12.5, fontWeight: 600, color: "var(--muted)", textDecoration: "underline", textUnderlineOffset: 3 };
  if (!ouvert) {
    return <button type="button" style={{ ...petit, marginBottom: 24 }} onClick={() => setOuvert(true)}>Un lien n'est pas le bon ? Signalez-le</button>;
  }
  const envoyer = (k: string) => {
    if (etat[k]) return;
    setEtat((e) => ({ ...e, [k]: "envoi" }));
    api.signalerLien(assoId, k)
      .then(() => setEtat((e) => ({ ...e, [k]: "ok" })))
      .catch(() => setEtat((e) => ({ ...e, [k]: "erreur" })));
  };
  const fini = Object.values(etat).some((v) => v === "ok");
  return (
    <div style={{ marginBottom: 24, padding: "12px 14px", borderRadius: 13, background: "var(--bg-soft)" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2)", marginBottom: 10 }}>
        {fini ? "Merci, c'est signalé : le lien sera vérifié." : "Quel lien n'est pas le bon ?"}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {liens.map(([k, label]) => {
          const e = etat[k];
          return (
            <button key={k} type="button" onClick={() => envoyer(k)} disabled={!!e && e !== "erreur"}
              style={{ height: 32, padding: "0 12px", borderRadius: "var(--radius-pill)", border: "1.5px solid var(--hairline)", background: e === "ok" ? "var(--ink)" : "var(--bg)", color: e === "ok" ? "#fff" : "var(--ink)", fontFamily: "var(--font)", fontWeight: 700, fontSize: 12.5, cursor: e && e !== "erreur" ? "default" : "pointer" }}>
              {e === "ok" ? `✓ ${label}` : e === "envoi" ? "Envoi…" : e === "erreur" ? `${label} : réessayer` : label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AssoSheet({ asso, onClose }: { asso: Association | null; onClose: () => void }) {
  const c = asso ? catById(asso.categoryId) : null; // couleur/libellé de la catégorie
  const website = asso?.social?.website ?? null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const events: EventItem[] = (asso as any)?.events ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const quality = (asso as any)?.qualityScore ?? null;
  // On garde uniquement les réseaux sociaux qu'on sait afficher (et qui ont une valeur),
  // en excluant le site web traité à part.
  const socialLinks = Object.entries(asso?.social ?? {}).filter(
    ([k, v]) => k !== "website" && v && SOCIAL_META[k],
  ) as Array<[string, string]>;

  return (
    <>
      {/* Voile sombre derrière le panneau : un clic dessus ferme la fiche. */}
      <div
        onClick={onClose}
        style={{
          position: "absolute", inset: 0, zIndex: 1200,
          background: "rgba(20,20,27,.28)", backdropFilter: "blur(2px)",
          opacity: asso ? 1 : 0, pointerEvents: asso ? "auto" : "none",
          transition: "opacity .32s ease",
        }}
      />
      <aside
        className="cm-scroll"
        style={{
          position: "absolute", top: 0, right: 0, bottom: 0, zIndex: 1201,
          width: "min(440px, 92vw)", background: "var(--bg)",
          boxShadow: "var(--shadow-sheet)", overflowY: "auto",
          transform: asso ? "translateX(0)" : "translateX(102%)",
          transition: "transform .4s cubic-bezier(.5,.1,.25,1)",
        }}
      >
        {asso && c && (
          <div>
            {/* Hero band — the only place we let color flood */}
            <div style={{ position: "relative", padding: "22px 26px 24px", background: `color-mix(in srgb, ${c.color} 9%, white)`, overflow: "hidden" }}>
              <div aria-hidden style={{ position: "absolute", inset: 0, opacity: 0.5 }}>
                <i style={{ position: "absolute", top: 14, right: 30, width: 14, height: 14, borderRadius: "50%", background: c.color, opacity: 0.5 }} />
                <i style={{ position: "absolute", top: 46, right: 70, width: 8, height: 8, borderRadius: 2, background: c.color, opacity: 0.35, transform: "rotate(20deg)" }} />
                <i style={{ position: "absolute", bottom: 18, right: 18, width: 10, height: 10, borderRadius: "50%", border: `2.5px solid ${c.color}`, opacity: 0.4 }} />
              </div>
              <div style={{ position: "relative", display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <CatBadge cat={asso.categoryId} solid />
                  {/* Badge qualité (tier A/B/C/D) masqué : c'est une métrique interne
                      au projet, le public n'en a pas besoin sur la fiche. */}
                </span>
                <button
                  onClick={onClose}
                  aria-label="Fermer"
                  style={{ display: "grid", placeItems: "center", width: 38, height: 38, borderRadius: "50%", border: 0, background: "var(--bg)", color: "var(--ink)", cursor: "pointer", boxShadow: "var(--shadow-card)" }}
                >
                  <Icon name="close" size={18} stroke={2.4} />
                </button>
              </div>
              <h2 style={{ position: "relative", fontSize: 30, fontWeight: 800, letterSpacing: "-0.035em", lineHeight: 1.05, margin: "0 0 10px", color: "var(--ink)" }}>
                {asso.name}
              </h2>
              <div style={{ position: "relative", display: "flex", alignItems: "center", flexWrap: "wrap", gap: 14, fontSize: 13.5, fontWeight: 600, color: "var(--ink-2)" }}>
                {(asso.city || asso.region) && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Icon name="pin" size={15} stroke={2.2} />
                    {[asso.city, asso.region].filter(Boolean).join(", ")}
                  </span>
                )}
                {asso.founded && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Icon name="calendar" size={15} stroke={2.2} />Depuis {asso.founded}
                  </span>
                )}
                {asso.geoApprox && (
                  <span
                    title="Adresse précise non disponible : l'association est positionnée au centre de sa commune."
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--muted)", fontStyle: "italic" }}
                  >
                    <Icon name="pin" size={14} stroke={2.2} /> localisation approximative
                  </span>
                )}
              </div>

              <div style={{ position: "relative", marginTop: 18 }}>
                <a
                  href={`https://www.ecosia.org/search?q=${encodeURIComponent(`association ${asso.name} ${asso.city ?? ""}`.trim())}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 14px", background: "var(--bg)", borderRadius: "var(--radius-pill)", border: "1px solid var(--hairline)", color: "var(--ink)", fontSize: 13, fontWeight: 700, textDecoration: "none", boxShadow: "var(--shadow-sm)" }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-soft)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg)"; }}
                >
                  <Icon name="search" size={14} stroke={2.4} />
                  Rechercher sur Ecosia
                </a>
              </div>
            </div>

            <div style={{ padding: "22px 26px 30px" }}>
              {/* Stats + need */}
              {(asso.members != null || asso.needs) && (
                <div style={{ display: "flex", gap: 10, marginBottom: 22 }}>
                  {asso.members != null && (
                    <div style={{ flex: 1, background: "var(--bg-soft)", borderRadius: 14, padding: "14px 16px" }}>
                      <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: "-0.03em", color: "var(--ink)" }}>{asso.members}</div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--muted)", marginTop: 2 }}>membres actifs</div>
                    </div>
                  )}
                  {asso.needs && (
                    <div style={{ flex: 1.4, borderRadius: 14, padding: "14px 16px", background: `color-mix(in srgb, ${c.color} 11%, white)` }}>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 800, letterSpacing: ".05em", textTransform: "uppercase", color: c.color }}>
                        <Icon name="sparkle" size={13} stroke={2.4} /> Recherche
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "var(--ink)", marginTop: 4, letterSpacing: "-0.01em" }}>{asso.needs}</div>
                    </div>
                  )}
                </div>
              )}

              {/* Description */}
              {asso.description && (
                <>
                  <h4 style={sheetH}>À propos</h4>
                  <p style={{ fontSize: 14.5, lineHeight: 1.6, color: "var(--ink-2)", margin: "0 0 20px", textWrap: "pretty" }}>{asso.description}</p>
                </>
              )}

              {/* Tags RNA masqués (codes internes D/S sans valeur UX) */}

              {/* Contact */}
              {(website || asso.email || asso.phone) && (
                <>
                  <h4 style={sheetH}>Contact</h4>
                  <div style={{ marginBottom: 24 }}>
                    {website && <SheetRow icon="globe" href={website}>{prettyUrl(website)}</SheetRow>}
                    {asso.email && <SheetRow icon="mail" href={`mailto:${asso.email}`}>{asso.email}</SheetRow>}
                    {asso.phone && <SheetRow icon="phone">{asso.phone}</SheetRow>}
                  </div>
                </>
              )}

              {/* Socials */}
              {socialLinks.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 26 }}>
                  {socialLinks.map(([k, v]) => (
                    <SocialBtn key={k} icon={SOCIAL_META[k]!.icon} label={SOCIAL_META[k]!.label} href={v} />
                  ))}
                </div>
              )}
              <SignalerLien
                key={asso.id}
                assoId={asso.id}
                liens={[
                  ...(website ? [["website", "Site web"] as [string, string]] : []),
                  ...socialLinks.filter(([k]) => ["facebook", "instagram", "helloasso"].includes(k))
                    .map(([k]) => [k, SOCIAL_META[k]!.label] as [string, string]),
                ]}
              />

              {/* Agenda à venir (événements OpenAgenda à proximité) */}
              {events.length > 0 && (
                <div style={{ marginBottom: 24 }}>
                  <h4 style={sheetH}>
                    Agenda à venir
                    {events.some((e) => !e.matchedAsso) && (
                      <span style={{ fontWeight: 600, textTransform: "none", letterSpacing: 0, color: "var(--muted)" }}> · à proximité</span>
                    )}
                  </h4>
                  {events.slice(0, 6).map((ev, idx) => (
                    <EventCard key={idx} ev={ev} color={c.color} />
                  ))}
                </div>
              )}

            </div>

            {/* Bouton Contacter — seulement si email dispo en DB */}
            {asso.email && (
              <div style={{ position: "sticky", bottom: 0, padding: "16px 26px 22px", background: "linear-gradient(to top, var(--bg) 72%, transparent)", display: "flex", gap: 10 }}>
                <a
                  href={`mailto:${asso.email}`}
                  className="btn btn-lg"
                  style={{ flex: 1, background: c.color, color: c.onLight ? "var(--ink)" : "#fff", boxShadow: `0 8px 22px color-mix(in srgb, ${c.color} 38%, transparent)`, textDecoration: "none" }}
                >
                  <Icon name="mail" size={18} stroke={2.2} />
                  Contacter
                </a>
                <button className="btn btn-ghost btn-lg" style={{ width: 56, padding: 0 }} aria-label="Partager">
                  <Icon name="arrowUpRight" size={20} stroke={2.2} />
                </button>
              </div>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
