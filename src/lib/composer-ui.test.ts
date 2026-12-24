import { describe, expect, it } from "vitest";
import { accountTagger, channelGroups } from "@/lib/account-view";
import { accountWarning } from "@/lib/account-warning";
import { editableTargets, initialDestinations, nextMediaSelection, saveThenRun, toggleDestination } from "@/lib/composer-ui";

const account = (id: string, platform: string, username: string, label: string | null, day: number, status = "ACTIVE") => ({
  id,
  platform,
  username,
  label,
  status,
  isPrincipal: false,
  createdAt: new Date(Date.UTC(2026, 6, day)),
});

const main = [
  account("ig", "INSTAGRAM", "chaine", null, 1),
  account("tt", "TIKTOK", "chaine", null, 2),
  account("yt", "YOUTUBE", "Chaine", null, 3),
];
const clips = [account("igC", "INSTAGRAM", "clips_ig", "Clips", 10), account("ytC", "YOUTUBE", "clips_yt", "Clips", 11)];

describe("comptes du composer", () => {
  it("regroupe les comptes par chaîne, chacun avec son nom", () => {
    const groups = channelGroups([...main, ...clips]);
    expect(groups.map((g) => g.accounts.map((a) => a.id))).toEqual([["ig", "tt", "yt"], ["igC", "ytC"]]);
    expect(groups[1].title).toBe("Clips");
    expect(groups[1].accounts[0].name).toContain("clips_ig");
  });

  it("nouveau post : pré-coché seulement si aucun réseau n'a plusieurs comptes", () => {
    expect(initialDestinations(channelGroups(main))).toEqual({ INSTAGRAM: "ig", TIKTOK: "tt", YOUTUBE: "yt" });
    // Deux chaînes : même TikTok, qui n'a qu'un compte, n'est pas coché d'avance.
    expect(initialDestinations(channelGroups([...main, ...clips]))).toEqual({});
  });

  it("post existant : ses comptes sont gardés, un compte déconnecté depuis est oublié", () => {
    const channels = channelGroups([...main, ...clips]);
    expect(initialDestinations(channels, { YOUTUBE: "ytC", TIKTOK: "supprime" })).toEqual({ YOUTUBE: "ytC" });
  });

  it("cocher un autre compte du même réseau remplace le premier", () => {
    const next = toggleDestination({ YOUTUBE: "yt", TIKTOK: "tt" }, { id: "ytC", platform: "YOUTUBE" }, true);
    expect(next).toEqual({ YOUTUBE: "ytC", TIKTOK: "tt" });
    expect(toggleDestination(next, { id: "ytC", platform: "YOUTUBE" }, false)).toEqual({ TIKTOK: "tt" });
  });

  it("avertit pour un compte à reconnecter, sans le retirer", () => {
    const expired = account("tt", "TIKTOK", "chaine", null, 2, "NEEDS_REAUTH");
    const [group] = channelGroups([main[0], expired]);
    expect(group.accounts.map((a) => a.id)).toEqual(["ig", "tt"]);
    expect(group.accounts[0].warning).toBeNull();
    expect(group.accounts[1].warning).toBe(accountWarning(expired));
    expect(accountWarning(expired)).toBeTruthy();
  });

  it("nomme le compte à côté du réseau dès qu'il y a un doute possible", () => {
    expect(accountTagger(main)(main[2])).toBeNull();
    expect(accountTagger([...main, ...clips])(main[2])).toContain("Chaine");
    expect(accountTagger([...main, ...clips])(main[1])).toBeNull(); // un seul TikTok
  });
});

describe("choix des médias", () => {
  it("un clic remplace le média ; « plusieurs médias » les ajoute", () => {
    expect(nextMediaSelection(["a"], "b", false)).toEqual(["b"]);
    expect(nextMediaSelection(["a"], "b", true)).toEqual(["a", "b"]);
    expect(nextMediaSelection(["a", "b"], "a", true)).toEqual(["b"]);
    expect(nextMediaSelection(["a"], "a", false)).toEqual([]);
  });
});

describe("saveThenRun", () => {
  function steps(saveResult: { error?: string; postId?: string }, runResult: { error?: string } = {}) {
    const calls: string[] = [];
    return {
      calls,
      save: async () => (calls.push("save"), saveResult),
      run: async (postId: string) => (calls.push(`run ${postId}`), runResult),
    };
  }

  it("brouillon modifié : enregistre AVANT de programmer", async () => {
    const s = steps({ postId: "p1" });
    expect(await saveThenRun({ postId: "p1", modified: true, ...s })).toEqual({ step: "done", postId: "p1" });
    expect(s.calls).toEqual(["save", "run p1"]);
  });

  it("enregistrement refusé : rien n'est programmé", async () => {
    const s = steps({ error: "Légende trop longue." });
    expect(await saveThenRun({ postId: "p1", modified: true, ...s })).toEqual({ step: "save", error: "Légende trop longue." });
    expect(s.calls).toEqual(["save"]);
  });

  it("rien de modifié : programme directement ; nouveau post : enregistre toujours", async () => {
    const same = steps({ postId: "p1" });
    await saveThenRun({ postId: "p1", modified: false, ...same });
    expect(same.calls).toEqual(["run p1"]);
    const fresh = steps({ postId: "p2" });
    await saveThenRun({ modified: false, ...fresh });
    expect(fresh.calls).toEqual(["save", "run p2"]);
  });

  it("programmation refusée : l'erreur remonte avec le brouillon enregistré", async () => {
    const s = steps({ postId: "p1" }, { error: "Date passée." });
    expect(await saveThenRun({ postId: "p1", modified: true, ...s })).toEqual({ step: "run", postId: "p1", error: "Date passée." });
  });
});

describe("brouillon déjà publié sur un compte, en attente sur un autre du même réseau", () => {
  const online = { platform: "YOUTUBE", status: "PUBLISHED", socialAccountId: "ytC" };
  const waiting = { platform: "YOUTUBE", status: "PENDING", socialAccountId: "yt" };
  const instagram = { platform: "INSTAGRAM", status: "PUBLISHED", socialAccountId: "ig" };

  it.each([[[online, waiting, instagram]], [[waiting, instagram, online]]])("la publication en attente reste modifiable, quel que soit l'ordre lu en base", (targets) => {
    const { targets: shown, served } = editableTargets(targets);
    expect(shown.map((t) => t.socialAccountId).sort()).toEqual(["ig", "yt"]);
    expect(served).toEqual(["INSTAGRAM"]);
  });
});
