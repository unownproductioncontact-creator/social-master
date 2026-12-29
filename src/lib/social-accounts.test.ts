// Plusieurs comptes par réseau (CLAUDE.md §44) : règles pures — compte principal, noms, désignation par le
// connecteur (« clips », « @pseudo »), ordre de priorité du choix, jamais de repli silencieux sur un autre compte.
import { describe, it, expect } from "vitest";
import {
  accountsOf,
  principalAccount,
  accountDisplayName,
  accountFullName,
  matchAccountRef,
  resolveAccount,
  cleanAccountLabel,
  cleanVideoLanguage,
  accountChoicesFrom,
  tiktokReplacementOf,
} from "@/lib/social-accounts";

const at = (iso: string) => new Date(iso);
const main = { id: "yt-main", platform: "YOUTUBE", username: "Pokemoha", label: null, isPrincipal: false, createdAt: at("2026-07-13T10:00:00Z") };
const clips = { id: "yt-clips", platform: "YOUTUBE", username: "Pokemoha Clips", label: "Clips", isPrincipal: false, createdAt: at("2026-11-13T10:00:00Z") };
const ig = { id: "ig-main", platform: "INSTAGRAM", username: "moha_pokemoh", label: "Principal", isPrincipal: false, createdAt: at("2026-07-09T10:00:00Z") };
const igClips = { id: "ig-clips", platform: "INSTAGRAM", username: "pokemoha_clips", label: "Clips", isPrincipal: false, createdAt: at("2026-11-13T11:00:00Z") };
const fb = { id: "fb", platform: "FACEBOOK", username: "Pokemoha", label: null, isPrincipal: false, createdAt: at("2026-10-20T10:00:00Z") };
const all = [clips, igClips, main, ig, fb];

describe("compte principal", () => {
  it("le plus ancien d'un réseau, peu importe l'ordre reçu", () => {
    expect(accountsOf(all, "YOUTUBE").map((a) => a.id)).toEqual(["yt-main", "yt-clips"]);
    expect(principalAccount(all, "INSTAGRAM")?.id).toBe("ig-main");
    expect(principalAccount(all, "TIKTOK")).toBeUndefined();
  });

  it("celui choisi par l'utilisateur passe devant le plus ancien, et devient le compte par défaut", () => {
    const chosen = [main, ig, igClips, { ...clips, isPrincipal: true }];
    expect(accountsOf(chosen, "YOUTUBE").map((a) => a.id)).toEqual(["yt-clips", "yt-main"]);
    expect(matchAccountRef(chosen, "YOUTUBE", "principal")?.id).toBe("yt-clips");
    expect(resolveAccount(chosen, "YOUTUBE", {})).toMatchObject({ account: { id: "yt-clips" } });
    expect(principalAccount(chosen, "INSTAGRAM")?.id).toBe("ig-main");
  });

  it("à date égale, ordre stable par identifiant", () => {
    const a = { ...main, id: "b" };
    const b = { ...main, id: "a" };
    expect(accountsOf([a, b], "YOUTUBE").map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("noms affichés", () => {
  it("nom donné, sinon @pseudo (nom de Page pour Facebook)", () => {
    expect(accountDisplayName(clips)).toBe("Clips");
    expect(accountDisplayName(main)).toBe("@Pokemoha");
    expect(accountDisplayName(fb)).toBe("Pokemoha");
    expect(accountFullName(igClips)).toBe("Clips (@pokemoha_clips)");
    expect(accountFullName(main)).toBe("@Pokemoha");
  });

  it("nom nettoyé, 40 caractères, vide = pas de nom", () => {
    expect(cleanAccountLabel("  Mes   clips ")).toBe("Mes clips");
    expect(cleanAccountLabel("   ")).toBeNull();
    expect(cleanAccountLabel("x".repeat(60))).toHaveLength(40);
  });

  it("langue des vidéos : seules les langues proposées passent, le reste = non indiquée", () => {
    expect(["fr", "en"].map(cleanVideoLanguage)).toEqual(["fr", "en"]);
    expect(["none", "", "français", "toString", null].map(cleanVideoLanguage)).toEqual([null, null, null, null, null]);
  });
});

describe("désignation par le connecteur", () => {
  it("nom (casse et accents ignorés), @pseudo, identifiant, « principal »", () => {
    expect(matchAccountRef(all, "YOUTUBE", "clips")?.id).toBe("yt-clips");
    expect(matchAccountRef(all, "YOUTUBE", " CLIPS ")?.id).toBe("yt-clips");
    expect(matchAccountRef(all, "INSTAGRAM", "@pokemoha_clips")?.id).toBe("ig-clips");
    expect(matchAccountRef(all, "INSTAGRAM", "ig-main")?.id).toBe("ig-main");
    expect(matchAccountRef(all, "YOUTUBE", "principal")?.id).toBe("yt-main");
    expect(matchAccountRef(all, "YOUTUBE", "Principale")?.id).toBe("yt-main");
    expect(matchAccountRef([{ ...clips, label: "Clipé" }], "YOUTUBE", "clipe")?.id).toBe("yt-clips");
  });

  it("le nom d'un compte d'un autre réseau ne compte pas", () => {
    expect(matchAccountRef(all, "TIKTOK", "clips")).toBeUndefined();
    expect(matchAccountRef(all, "YOUTUBE", "ig-clips")).toBeUndefined();
  });
});

describe("choix du compte d'une cible", () => {
  it("par défaut : le principal ; en modification : le compte déjà choisi", () => {
    expect(resolveAccount(all, "YOUTUBE", {})).toEqual({ account: main });
    expect(resolveAccount(all, "YOUTUBE", { previousAccountId: "yt-clips" })).toEqual({ account: clips });
    // Compte du brouillon déconnecté depuis : retour au principal.
    expect(resolveAccount(all, "YOUTUBE", { previousAccountId: "disparu" })).toEqual({ account: main });
  });

  it("identifiant explicite > nom > compte du brouillon ; null = le principal", () => {
    expect(resolveAccount(all, "YOUTUBE", { accountId: "yt-clips", accountRef: "principal" })).toEqual({ account: clips });
    expect(resolveAccount(all, "YOUTUBE", { accountRef: "clips", previousAccountId: "yt-main" })).toEqual({ account: clips });
    expect(resolveAccount(all, "YOUTUBE", { accountId: null, previousAccountId: "yt-clips" })).toEqual({ account: main });
    expect(resolveAccount(all, "YOUTUBE", { accountRef: null, previousAccountId: "yt-clips" })).toEqual({ account: main });
  });

  it("désignation inconnue = erreur avec la liste des comptes, jamais un autre compte", () => {
    const byRef = resolveAccount(all, "YOUTUBE", { accountRef: "gaming" });
    expect("error" in byRef && byRef.error).toMatch(/Aucun compte YouTube « gaming ».*Clips \(@Pokemoha Clips\)/);
    const byId = resolveAccount(all, "INSTAGRAM", { accountId: "yt-clips" });
    expect("error" in byId && byId.error).toMatch(/introuvable/);
    const none = resolveAccount(all, "TIKTOK", {});
    expect("error" in none && none.error).toBe("Connectez d'abord votre compte TikTok.");
  });
});

describe("choix proposés dans le composer", () => {
  it("par réseau, le principal d'abord, réseaux sans compte absents", () => {
    expect(accountChoicesFrom(all)).toEqual({
      INSTAGRAM: [
        { id: "ig-main", name: "Principal (@moha_pokemoh)" },
        { id: "ig-clips", name: "Clips (@pokemoha_clips)" },
      ],
      YOUTUBE: [
        { id: "yt-main", name: "@Pokemoha" },
        { id: "yt-clips", name: "Clips (@Pokemoha Clips)" },
      ],
      FACEBOOK: [{ id: "fb", name: "Pokemoha" }],
    });
  });
});

describe("compte TikTok remplacé par une nouvelle connexion (§45)", () => {
  const old = { id: "old", platform: "TIKTOK", username: "Pokemoha", label: null as string | null, isPrincipal: false, createdAt: at("2026-07-08T10:00:00Z"), status: "NEEDS_REAUTH" };
  const current = { ...old, id: "new", label: "Pokemoha", isPrincipal: false, createdAt: at("2026-12-19T11:40:00Z"), status: "ACTIVE" };
  const story = { ...current, id: "story", username: "Pokemon Story", label: null };

  it("ancien déconnecté + un seul compte actif du même nom, plus récent → proposé", () => {
    expect(tiktokReplacementOf([story, current, old], "old")?.id).toBe("new");
  });

  it("jamais dans l'autre sens, ni pour un compte qui marche, ni entre deux noms différents", () => {
    expect(tiktokReplacementOf([old, current, story], "new")).toBeUndefined();
    expect(tiktokReplacementOf([{ ...old, status: "ACTIVE" }, current], "old")).toBeUndefined();
    expect(tiktokReplacementOf([old, story], "old")).toBeUndefined();
    expect(tiktokReplacementOf([old, { ...current, status: "NEEDS_REAUTH" }], "old")).toBeUndefined();
    expect(tiktokReplacementOf([old, { ...current, createdAt: at("2026-07-01T10:00:00Z") }], "old")).toBeUndefined();
  });

  it("ambigu (deux comptes du même nom) ou autre réseau → rien", () => {
    expect(tiktokReplacementOf([old, current, { ...current, id: "new2" }], "old")).toBeUndefined();
    const yt = (a: typeof old) => ({ ...a, platform: "YOUTUBE" });
    expect(tiktokReplacementOf([yt(old), yt(current)], "old")).toBeUndefined();
  });
});
