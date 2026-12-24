// Rendu serveur des écrans modifiés (pas de navigateur ici) : le compte de chaque case, les avertissements et
// les boutons de relance sont bien AFFICHÉS, pas seulement calculés.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { channelGroups } from "@/lib/account-view";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), unstable_rethrow: vi.fn() }));
vi.mock("@/lib/actions/posts", () => ({}));
vi.mock("@/lib/actions/bulk", () => ({}));
vi.mock("@/lib/actions/bulk-info", () => ({}));
vi.mock("@/lib/actions/media", () => ({}));

const { PostComposerForm } = await import("@/components/composer/post-composer-form");
const { SchedulePanel } = await import("@/components/composer/schedule-panel");
const { NeedsAttentionCard, TikTokToFinishCard } = await import("@/components/dashboard/needs-attention-card");
const { BulkCard } = await import("@/components/bulk/bulk-card");
const { default: AppError } = await import("@/app/(app)/error");

const TZ = "Europe/Paris";
const account = (id: string, platform: string, username: string, label: string | null, status = "ACTIVE") => ({
  id, platform, username, label, status, isPrincipal: false, createdAt: new Date(`2026-07-0${id.length}T00:00:00Z`),
});
const media = { id: "m1", url: "/v.mp4", thumbnailUrl: null, mimeType: "video/mp4", isVideo: true, name: "v.mp4" };
const count = (html: string, text: string) => html.split(text).length - 1;

function composer(accounts: ReturnType<typeof account>[], initialPost?: Record<string, unknown>) {
  return renderToStaticMarkup(
    createElement(PostComposerForm, { mediaOptions: [media, { ...media, id: "m2" }], channels: channelGroups(accounts), timezone: TZ, initialPost })
  );
}

describe("composer", () => {
  it("deux chaînes : chaque case nomme son compte, aucune n'est cochée, le compte expiré est signalé", () => {
    const html = composer([
      account("a", "YOUTUBE", "Chaine", null),
      account("bb", "YOUTUBE", "chaine_clips", "Clips", "NEEDS_REAUTH"),
    ]);
    expect(html).toContain("chaine_clips");
    expect(html).toContain("Ouvrir Connexions");
    expect(html).toContain("Aucun compte coché");
  });

  it("un seul compte par réseau : coché, et l'écran dit où le post partira", () => {
    const html = composer([account("a", "INSTAGRAM", "chaine", null)]);
    expect(html).toContain("Partira sur");
    expect(html).not.toContain("Ouvrir Connexions");
  });

  it("un brouillon existant se programme depuis le formulaire, qui enregistre d'abord l'écran", () => {
    const html = composer([account("a", "INSTAGRAM", "chaine", null)], { id: "p1", mediaAssetIds: ["m1"], destinations: { INSTAGRAM: "a" } });
    for (const label of ["Programmer", "Publier maintenant", "Enregistrer le brouillon"]) expect(html).toContain(label);
  });
});

describe("panneau de programmation", () => {
  const target = (extra: Record<string, unknown>) => ({
    id: "t1", platform: "INSTAGRAM", status: "FAILED", errorCode: null, errorMessage: "Échec", platformPostUrl: null, scheduledAt: null, ...extra,
  });
  const panel = (postStatus: string, targets: ReturnType<typeof target>[]) =>
    renderToStaticMarkup(createElement(SchedulePanel, { postId: "p1", postStatus, scheduledAt: new Date(), timezone: TZ, targets }));

  it("brouillon : plus de second bouton « Programmer » à côté du formulaire", () => {
    expect(panel("DRAFT", [target({ status: "PENDING" })])).toBe("");
    const served = panel("DRAFT", [target({ status: "PUBLISHED", errorMessage: null }), target({ id: "t2", status: "PENDING" })]);
    expect(served).toContain("Déjà transmis");
    expect(served).not.toContain("Programmer");
  });

  it("jamais parti ou interrompu : boutons de relance ; autre échec : correction seulement", () => {
    for (const errorCode of ["late_not_published", "check_before_retry"]) {
      const html = panel("FAILED", [target({ errorCode })]);
      expect(html).toContain("Publier quand même");
      expect(html).toContain("Choisir une date");
    }
    expect(panel("FAILED", [target({ errorCode: "autre" })])).not.toContain("Publier quand même");
  });

  it("programmé, avec un réseau peut-être déjà en ligne : annuler demande d'abord de vérifier", () => {
    const confirmed = /aria-haspopup="dialog"[^>]*>Annuler la programmation/;
    const waiting = target({ id: "t2", platform: "YOUTUBE", status: "PENDING", errorMessage: null });
    expect(panel("SCHEDULED", [target({ errorCode: "check_before_retry" }), waiting])).toMatch(confirmed);
    const plain = panel("SCHEDULED", [waiting]);
    expect(plain).toContain("Annuler la programmation");
    expect(plain).not.toMatch(confirmed);
  });

  it("compte à reconnecter : signalé tant que la cible n'est pas partie", () => {
    const accountWarning = "Compte à reconnecter";
    expect(panel("SCHEDULED", [target({ status: "PENDING", accountWarning })])).toContain(accountWarning);
    expect(panel("PUBLISHED", [target({ status: "PUBLISHED", accountWarning })])).not.toContain(accountWarning);
  });
});

describe("tableau de bord", () => {
  it("« À vérifier » : absent quand tout va bien, sinon dit quoi et propose la relance", () => {
    expect(renderToStaticMarkup(createElement(NeedsAttentionCard, { posts: [], accountWarnings: [], timezone: TZ }))).toBe("");
    const problem = { id: "t1", platform: "INSTAGRAM", account: "Clips", late: false, scheduledAt: null, errorMessage: "Pas publié." };
    const html = renderToStaticMarkup(
      createElement(NeedsAttentionCard, {
        posts: [
          { id: "p1", caption: "Un", problems: [problem], retry: "late" as const },
          { id: "p2", caption: "Deux", problems: [{ ...problem, late: true, scheduledAt: new Date() }], retry: null },
        ],
        accountWarnings: ["Compte à reconnecter"],
        timezone: TZ,
      })
    );
    for (const text of ["À vérifier", "Pas publié.", "toujours pas publié", "En retard", "Compte à reconnecter"]) expect(html).toContain(text);
    expect(count(html, "Publier quand même")).toBe(1);
  });

  it("« TikTok à finaliser » a un bouton « C’est fait »", () => {
    const draft = { targetId: "t1", postId: "p1", caption: "Un", hashtags: [], captionOverride: null };
    expect(renderToStaticMarkup(createElement(TikTokToFinishCard, { drafts: [draft] }))).toContain("C’est fait");
  });
});

const bulkCard = (platforms: { tiktok: boolean; instagram: boolean; youtube: boolean }) =>
  renderToStaticMarkup(
    createElement(BulkCard, {
      card: {
        key: "c1", bulkKey: "carte-0001", mediaAssetId: "m1", name: "v.mp4", url: "/v.mp4", thumbnailUrl: null, isVideo: true,
        caption: "", hashtagsText: "", platforms,
        dateTime: "2026-12-24T23:30", tiktokTime: "", instagramTime: "", youtubeTime: "", timeTouched: false, result: { status: "idle" as const },
      },
      index: 0, timingMode: "offset" as const, disabled: false, timezone: TZ, onChange: vi.fn(), onRemove: vi.fn(),
      accounts: { tiktok: { name: "@chaine_tt", warning: null }, instagram: { name: "@chaine_ig", warning: "x" } },
    })
  );

it("publication en masse : chaque case nomme le compte utilisé et signale celui à reconnecter", () => {
  const html = bulkCard({ tiktok: true, instagram: true, youtube: false });
  for (const text of ["@chaine_tt", "@chaine_ig", "(non connecté)"]) expect(html).toContain(text);
  expect(count(html, "à reconnecter")).toBe(1);
  expect(html).not.toContain("23 h"); // l'avertissement de nuit n'existe plus
});

it("publication en masse : un réseau coché dont le compte n'est plus connecté peut être décoché", () => {
  const disabledBoxes = (html: string) => count(html, 'aria-disabled="true"');
  expect(disabledBoxes(bulkCard({ tiktok: true, instagram: true, youtube: false }))).toBe(1);
  expect(disabledBoxes(bulkCard({ tiktok: true, instagram: true, youtube: true }))).toBe(0);
});

it("erreur de page : un message simple et « Réessayer »", () => {
  expect(renderToStaticMarkup(createElement(AppError, { error: new Error("x"), retry: vi.fn() }))).toContain("Réessayer");
});
