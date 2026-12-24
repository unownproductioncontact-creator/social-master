import { describe, it, expect, vi } from "vitest";
import { deliverInstagram, pickPublishedMedia, type InstagramDeliveryDeps } from "@/lib/instagram-publish";
import { UnverifiedPublishError } from "@/lib/errors";

function deps(over: Partial<InstagramDeliveryDeps> = {}) {
  const order: string[] = [];
  const d: InstagramDeliveryDeps = {
    existing: null,
    prepare: vi.fn(async () => (order.push("prepare"), "neuf")),
    save: vi.fn(async (id) => void order.push(`save:${id}`)),
    status: vi.fn(async () => "FINISHED"),
    beforePublish: () => {},
    publish: vi.fn(async (id) => (order.push(`publish:${id}`), { id: "m", permalink: null })),
    findPublished: vi.fn(async () => ({ id: "retrouvé", permalink: "https://ig/r" })),
    ...over,
  };
  return { d, order };
}

describe("deliverInstagram", () => {
  it("premier envoi : le conteneur est noté AVANT d'être publié", async () => {
    const { d, order } = deps();
    await deliverInstagram(d);
    expect(order).toEqual(["prepare", "save:neuf", "publish:neuf"]);
  });

  it.each(["EXPIRED", "ERROR"])("conteneur %s : jamais en ligne, on repart d'un neuf", async (status) => {
    const { d, order } = deps({ existing: "vieux", status: vi.fn(async () => status) });
    await deliverInstagram(d);
    expect(order).toEqual(["save:null", "prepare", "save:neuf", "publish:neuf"]);
  });

  it("statut illisible à la reprise : on revérifiera plus tard, rien n'est créé ni publié", async () => {
    const { d, order } = deps({ existing: "vieux", status: vi.fn(async () => Promise.reject(new Error("500"))) });
    await expect(deliverInstagram(d)).rejects.toBeInstanceOf(UnverifiedPublishError);
    expect(order).toEqual([]);
  });

  it("refus net (4xx) : l'erreur d'origine remonte pour être classée", async () => {
    const refusal = new Error('Graph API Instagram échouée (400): {"error":{"code":9}}');
    const { d } = deps({ publish: vi.fn(async () => Promise.reject(refusal)) });
    await expect(deliverInstagram(d)).rejects.toBe(refusal);
    expect(d.status).not.toHaveBeenCalled();
  });

  it("reprise, refus net : il ne dit rien de la première demande, le statut du conteneur tranche", async () => {
    const refusal = new Error('Graph API Instagram échouée (400): {"error":{"code":24}}');
    const resume = (after: () => Promise<string>) => {
      const status = vi.fn(after).mockResolvedValueOnce("FINISHED");
      return deliverInstagram(deps({ existing: "vieux", status, publish: vi.fn(async () => Promise.reject(refusal)) }).d);
    };
    await expect(resume(async () => "PUBLISHED")).resolves.toEqual({ id: "retrouvé", permalink: "https://ig/r" });
    await expect(resume(async () => "FINISHED")).rejects.toBe(refusal);
    await expect(resume(async () => Promise.reject(new Error("500")))).rejects.toBeInstanceOf(UnverifiedPublishError);
  });

  it("heure trop dépassée : un conteneur prêt n'est pas publié", async () => {
    const { d, order } = deps({
      existing: "vieux",
      beforePublish: () => {
        throw new Error("trop tard");
      },
    });
    await expect(deliverInstagram(d)).rejects.toThrow("trop tard");
    expect(order).toEqual([]);
  });
});

describe("pickPublishedMedia", () => {
  const startedAt = new Date("2026-12-24T18:00:00Z");
  it("même légende (espaces près), après le début de l'envoi, pas déjà rattaché ; le plus ancien d'abord", () => {
    const items = [
      { id: "suivant", caption: "Salut  à tous", timestamp: "2026-12-24T18:30:00+0000" },
      { id: "connu", caption: "Salut à tous", timestamp: "2026-12-24T18:02:00+0000" },
      { id: "notre", caption: "Salut à tous\n", timestamp: "2026-12-24T18:01:00+0000" },
      { id: "avant", caption: "Salut à tous", timestamp: "2026-12-24T17:00:00+0000" },
    ];
    const sent = { caption: "Salut à tous", startedAt, knownIds: new Set(["connu"]) };
    expect(pickPublishedMedia(items, sent)?.id).toBe("notre");
    expect(pickPublishedMedia([{ id: "x", caption: "Autre", timestamp: "2026-12-24T18:01:00+0000" }], sent)).toBeNull();
  });
});
