import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildInstagramAuthorizeUrl,
  exchangeCodeForShortLivedToken,
  fetchInstagramProfile,
  createMediaContainer,
  prepareInstagramMedia,
  prepareInstagramCarousel,
  publishContainer,
  fetchMediaPermalink,
  getContentPublishingLimit,
  listInstagramMediaPage,
  fetchInstagramMediaInsights,
  fetchInstagramAccountTotals,
  MEDIA_LIST_FIELDS,
} from "@/lib/providers/instagram";

// Tests du flux de publication Instagram avec `fetch` MOCKÉ (aucun token/réseau réel). Exercent le
// code qui n'avait jamais tourné (le vrai run étant bloqué faute de compte Meta) et valident les
// correctifs de l'audit du 09/07 : normalisation `permissions` CSV→tableau, déballage `data[]` de
// /me, distinction conteneur ERROR (rejet) vs délai, séquence container→poll→publish→permalink.

function res(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

type Call = { url: string; method: string; body?: URLSearchParams };
let calls: Call[];

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body instanceof URLSearchParams ? init.body : undefined,
      });
      return handler(url, init);
    })
  );
}

beforeEach(() => {
  process.env.META_APP_ID = "ig-app-id";
  process.env.META_APP_SECRET = "ig-app-secret";
  process.env.APP_URL = "https://social-master-jitq.onrender.com";
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAuth / profil", () => {
  it("URL d'autorisation : scopes CSV, redirect_uri et state corrects", () => {
    const u = new URL(buildInstagramAuthorizeUrl("state123"));
    expect(u.origin + u.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(u.searchParams.get("scope")).toBe(
      "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights"
    );
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("state")).toBe("state123");
    expect(u.searchParams.get("redirect_uri")).toBe(
      "https://social-master-jitq.onrender.com/api/oauth/instagram/callback"
    );
  });

  it("FIX CRITIQUE : permissions renvoyées en CSV sont normalisées en tableau", async () => {
    mockFetch(() =>
      res({
        access_token: "short",
        user_id: 12345,
        permissions: "instagram_business_basic,instagram_business_content_publish",
      })
    );
    const r = await exchangeCodeForShortLivedToken("code123");
    expect(r.permissions).toEqual(["instagram_business_basic", "instagram_business_content_publish"]);
    expect(r.user_id).toBe("12345"); // toujours une chaîne, même si l'API renvoie un nombre
  });

  it("échange de code : déballe { data: [...] } et accepte permissions déjà en tableau", async () => {
    mockFetch(() => res({ data: [{ access_token: "s", user_id: "9", permissions: ["a", "b"] }] }));
    const r = await exchangeCodeForShortLivedToken("c");
    expect(r.permissions).toEqual(["a", "b"]);
    expect(r.access_token).toBe("s");
  });

  it("FIX MAJEUR : /me enveloppé dans data[] est déballé", async () => {
    mockFetch(() => res({ data: [{ user_id: "42", username: "moha", account_type: "BUSINESS" }] }));
    const p = await fetchInstagramProfile("token");
    expect(p.user_id).toBe("42");
    expect(p.username).toBe("moha");
    expect(p.account_type).toBe("BUSINESS");
  });
});

describe("Publication média unique", () => {
  it("Reel : container → poll (IN_PROGRESS→FINISHED) → publish → permalink", async () => {
    let statusCalls = 0;
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && url.includes("/media_publish")) return res({ id: "media_final" });
      if (method === "POST" && url.includes("/media")) return res({ id: "container_1" });
      if (url.includes("fields=status_code")) {
        statusCalls++;
        return res({ status_code: statusCalls < 2 ? "IN_PROGRESS" : "FINISHED" });
      }
      if (url.includes("fields=permalink")) return res({ permalink: "https://instagram.com/p/x" });
      return res({}, false, 500);
    });

    const { containerId } = await prepareInstagramMedia(
      { igUserId: "ig", accessToken: "t", caption: "hey", mediaType: "REELS", mediaUrl: "https://m/v.mp4" },
      1, // pollIntervalMs = 1 ms pour le test
      5000
    );
    // Prêt, mais rien n'est publié : c'est ici que le worker note le conteneur (publish-trace.ts).
    expect(containerId).toBe("container_1");
    expect(calls.some((c) => c.url.includes("/media_publish"))).toBe(false);
    const mediaId = await publishContainer("ig", containerId, "t");
    expect(mediaId).toBe("media_final");
    expect(await fetchMediaPermalink(mediaId, "t")).toBe("https://instagram.com/p/x");
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    // Le container Reel porte bien media_type REELS + video_url.
    const containerPost = calls.find((c) => c.method === "POST" && c.body?.get("media_type") === "REELS");
    expect(containerPost?.body?.get("video_url")).toBe("https://m/v.mp4");
  });

  it("FIX : un conteneur en ERROR lève ig_container_error (→ rejet de contenu, pas de retry)", async () => {
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && url.includes("/media")) return res({ id: "c1" });
      if (url.includes("fields=status_code")) return res({ status_code: "ERROR" });
      return res({}, false, 500);
    });
    await expect(
      prepareInstagramMedia(
        { igUserId: "ig", accessToken: "t", caption: "x", mediaType: "REELS", mediaUrl: "https://m/v.mp4" },
        1,
        5000
      )
    ).rejects.toThrow(/ig_container_error/);
  });

  it("collaborateurs : tableau JSON de pseudos sur un Reel et une image, jamais sur une Story", async () => {
    mockFetch(() => res({ id: "cont1" }));
    const base = { igUserId: "ig", accessToken: "t", caption: "c", collaborators: ["a.b", "c_d"] };
    await createMediaContainer({ ...base, mediaType: "REELS", mediaUrl: "https://m/v.mp4" });
    await createMediaContainer({ ...base, mediaType: "IMAGE", mediaUrl: "https://m/i.jpg" });
    await createMediaContainer({ ...base, mediaType: "STORIES", mediaUrl: "https://m/s.mp4", isVideo: true });
    const posts = calls.filter((c) => c.method === "POST");
    expect(JSON.parse(posts[0].body!.get("collaborators")!)).toEqual(["a.b", "c_d"]);
    expect(JSON.parse(posts[1].body!.get("collaborators")!)).toEqual(["a.b", "c_d"]);
    expect(posts[2].body?.get("collaborators")).toBeNull();
  });

  it("réel d'essai : trial_params JSON sur un Reel, jamais sur une image ni une Story", async () => {
    mockFetch(() => res({ id: "cont1" }));
    const base = { igUserId: "ig", accessToken: "t", caption: "c", trialStrategy: "SS_PERFORMANCE" as const };
    await createMediaContainer({ ...base, mediaType: "REELS", mediaUrl: "https://m/v.mp4" });
    await createMediaContainer({ ...base, mediaType: "IMAGE", mediaUrl: "https://m/i.jpg" });
    await createMediaContainer({ ...base, mediaType: "STORIES", mediaUrl: "https://m/s.mp4", isVideo: true });
    await createMediaContainer({ ...base, trialStrategy: null, mediaType: "REELS", mediaUrl: "https://m/v.mp4" });
    const posts = calls.filter((c) => c.method === "POST");
    expect(JSON.parse(posts[0].body!.get("trial_params")!)).toEqual({ graduation_strategy: "SS_PERFORMANCE" });
    expect(posts[1].body?.get("trial_params")).toBeNull();
    expect(posts[2].body?.get("trial_params")).toBeNull();
    expect(posts[3].body?.get("trial_params")).toBeNull();
  });

  it("sans collaborateurs : aucun paramètre collaborators envoyé", async () => {
    mockFetch(() => res({ id: "cont1" }));
    await createMediaContainer({ igUserId: "ig", accessToken: "t", caption: "c", mediaType: "IMAGE", mediaUrl: "u", collaborators: [] });
    expect(calls.find((c) => c.method === "POST")?.body?.get("collaborators")).toBeNull();
  });

  it("FIX : une Story n'envoie PAS de caption dans son conteneur", async () => {
    mockFetch(() => res({ id: "cont1" }));
    await createMediaContainer({
      igUserId: "ig",
      accessToken: "t",
      caption: "hello #tag",
      mediaType: "STORIES",
      mediaUrl: "https://m/s.mp4",
      isVideo: true,
    });
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body?.get("media_type")).toBe("STORIES");
    expect(post?.body?.get("caption")).toBeNull();
    expect(post?.body?.get("video_url")).toBe("https://m/s.mp4");
  });
});

describe("Carrousel", () => {
  it("enfants (is_carousel_item) → parent (CAROUSEL + children CSV), prêt à publier", async () => {
    const posts: URLSearchParams[] = [];
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        posts.push(init!.body as URLSearchParams);
        if (url.includes("/media_publish")) return res({ id: "carousel_final" });
        return res({ id: `cont_${posts.length}` });
      }
      if (url.includes("fields=status_code")) return res({ status_code: "FINISHED" });
      if (url.includes("fields=permalink")) return res({ permalink: "https://ig/c" });
      return res({}, false, 500);
    });

    const parentId = await prepareInstagramCarousel(
      "ig",
      "t",
      "cap",
      [
        { mediaUrl: "https://m/1.jpg", isVideo: false },
        { mediaUrl: "https://m/2.mp4", isVideo: true },
      ],
      1,
      5000,
      ["collab.un"]
    );
    expect(parentId).toBe("cont_3");
    // Les 2 enfants portent is_carousel_item=true, sans collaborateurs.
    const children = posts.filter((p) => p.get("is_carousel_item") === "true");
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.get("collaborators") === null)).toBe(true);
    // Le parent est un CAROUSEL avec une liste children (CSV de 2 IDs) et porte les collaborateurs.
    const parent = posts.find((p) => p.get("media_type") === "CAROUSEL");
    expect(parent).toBeTruthy();
    expect(parent!.get("children")).toContain(",");
    expect(JSON.parse(parent!.get("collaborators")!)).toEqual(["collab.un"]);
  });

  it("dix vidéos lentes : l'attente est bornée pour TOUT le carrousel, pas vidéo par vidéo", async () => {
    mockFetch((url, init) => ((init?.method ?? "GET") === "POST" ? res({ id: "c" }) : res({ status_code: "IN_PROGRESS" })));
    const start = Date.now();
    await expect(
      prepareInstagramCarousel("ig", "t", "c", Array.from({ length: 10 }, () => ({ mediaUrl: "u", isVideo: true })), 5, 60)
    ).rejects.toThrow(/ig_container_timeout/);
    expect(Date.now() - start).toBeLessThan(400);
    // Toutes les vidéos sont confiées à Meta avant d'attendre la première.
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(10);
  });

  it("chaque appel a un délai maximal : une connexion muette ne bloque pas la file", async () => {
    const signals: unknown[] = [];
    mockFetch((_url, init) => {
      signals.push(init?.signal);
      return res({ id: "m" });
    });
    await publishContainer("ig", "c", "t");
    await createMediaContainer({ igUserId: "ig", accessToken: "t", caption: "c", mediaType: "IMAGE", mediaUrl: "u" });
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it("refuse un carrousel hors bornes 2–10", async () => {
    mockFetch(() => res({ id: "x" }));
    await expect(
      prepareInstagramCarousel("ig", "t", "c", [{ mediaUrl: "u", isVideo: false }], 1, 5000)
    ).rejects.toThrow(/2 (et|à) 10|entre 2/i);
  });
});

describe("Quota", () => {
  it("lit config.quota_total, retombe sur 25 (conservateur) si config absent", async () => {
    mockFetch(() => res({ data: [{ quota_usage: 3, config: { quota_total: 50 } }] }));
    expect(await getContentPublishingLimit("ig", "t")).toEqual({ quotaUsage: 3, quotaTotal: 50 });

    mockFetch(() => res({ data: [{ quota_usage: 1 }] }));
    expect(await getContentPublishingLimit("ig", "t")).toEqual({ quotaUsage: 1, quotaTotal: 25 });
  });

  it("P2-7a : passe un AbortSignal au fetch quand un timeout est fourni (rétro-compatible sans arg)", async () => {
    let sawSignal = false;
    mockFetch((_url, init) => {
      if (init?.signal instanceof AbortSignal) sawSignal = true;
      return res({ data: [{ quota_usage: 2, config: { quota_total: 50 } }] });
    });

    // Timeout explicite (le chemin bulk passe 3000 ms) : la valeur de retour est inchangée…
    const r = await getContentPublishingLimit("ig", "t", 3000);
    expect(r).toEqual({ quotaUsage: 2, quotaTotal: 50 });
    // …et un AbortSignal a bien été fourni au fetch.
    expect(sawSignal).toBe(true);
  });
});

describe("Couverture d'un Reel (cover_url, §37)", () => {
  /** Faux Graph API : le conteneur répond selon `onContainer`, le reste suit le chemin nominal. */
  function graph(onContainer: (body: URLSearchParams | undefined) => Response) {
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && url.includes("/media_publish")) return res({ id: "media_final" });
      if (method === "POST" && url.includes("/media")) {
        return onContainer(init?.body instanceof URLSearchParams ? init.body : undefined);
      }
      if (url.includes("fields=status_code")) return res({ status_code: "FINISHED" });
      if (url.includes("fields=permalink")) return res({ permalink: "https://instagram.com/reel/x" });
      return res({}, false, 500);
    });
  }

  it("cover_url envoyé avec le Reel, thumb_offset gardé en repli", async () => {
    graph(() => res({ id: "c1" }));
    const r = await prepareInstagramMedia(
      {
        igUserId: "ig",
        accessToken: "t",
        caption: "x",
        mediaType: "REELS",
        mediaUrl: "https://w/v.mp4",
        coverUrl: "https://w/cover.jpg",
        thumbOffsetMs: 900,
      },
      1,
      5000
    );
    expect(r.coverIgnored).toBeUndefined();
    const container = calls.find((c) => c.method === "POST" && c.body?.get("media_type") === "REELS")!;
    expect(container.body?.get("cover_url")).toBe("https://w/cover.jpg");
    expect(container.body?.get("thumb_offset")).toBe("900");
  });

  it("couverture refusée à la création du conteneur (4xx) : conteneur recréé SANS elle, le Reel part", async () => {
    graph((body) =>
      body?.get("cover_url")
        ? res({ error: { message: "Invalid parameter", type: "OAuthException", code: 100 } }, false, 400)
        : res({ id: "c2" })
    );
    const r = await prepareInstagramMedia(
      { igUserId: "ig", accessToken: "t", caption: "x", mediaType: "REELS", mediaUrl: "https://w/v.mp4", coverUrl: "https://w/cover.jpg" },
      1,
      5000
    );
    expect(r.containerId).toBe("c2");
    expect(r.coverIgnored).toMatch(/\(400\)/);
    const containers = calls.filter((c) => c.method === "POST" && c.body?.get("media_type") === "REELS");
    expect(containers).toHaveLength(2);
    expect(containers[1].body?.get("cover_url")).toBeNull();
  });

  it("sans couverture, une erreur 4xx du conteneur remonte telle quelle (pas de second essai)", async () => {
    graph(() => res({ error: { message: "Invalid parameter", code: 100 } }, false, 400));
    await expect(
      prepareInstagramMedia({ igUserId: "ig", accessToken: "t", caption: "x", mediaType: "REELS", mediaUrl: "https://w/v.mp4" }, 1, 5000)
    ).rejects.toThrow(/\(400\)/);
    expect(calls.filter((c) => c.method === "POST" && c.body?.get("media_type") === "REELS")).toHaveLength(1);
  });
});

describe("Statistiques (§43)", () => {
  it("liste des médias : champs, taille de page, curseur ; fin seulement quand paging.next manque", async () => {
    mockFetch((url) =>
      url.includes("after=c1")
        ? res({ data: [], paging: { cursors: { after: "c2" } } })
        : res({ data: [{ id: "m1", media_type: "VIDEO" }, { nope: true }], paging: { next: "https://next", cursors: { after: "c1" } } })
    );
    const page1 = await listInstagramMediaPage("ig-1", "tok", { fields: MEDIA_LIST_FIELDS });
    expect(page1).toEqual({ items: [{ id: "m1", media_type: "VIDEO" }], after: "c1" });
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/v25.0/ig-1/media");
    expect(url.searchParams.get("fields")).toBe(MEDIA_LIST_FIELDS);
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("access_token")).toBe("tok");
    const page2 = await listInstagramMediaPage("ig-1", "tok", { fields: MEDIA_LIST_FIELDS, after: "c1" });
    expect(page2).toEqual({ items: [], after: null });
  });

  it("statistiques d'un média et du compte : paramètres exacts", async () => {
    mockFetch(() => res({ data: [] }));
    await fetchInstagramMediaInsights("m1", "tok", ["views", "reach"]);
    await fetchInstagramAccountTotals("ig-1", "tok", ["views"], { since: 100, until: 200 });
    const media = new URL(calls[0].url);
    expect(media.pathname).toBe("/v25.0/m1/insights");
    expect(media.searchParams.get("metric")).toBe("views,reach");
    const account = new URL(calls[1].url);
    expect(account.pathname).toBe("/v25.0/ig-1/insights");
    expect(Object.fromEntries(account.searchParams)).toMatchObject({
      metric: "views",
      period: "day",
      metric_type: "total_value",
      since: "100",
      until: "200",
    });
  });

  it("refus de Meta : l'erreur garde le corps JSON (classement par code)", async () => {
    mockFetch(() => res({ error: { code: 10, message: "permission" } }, false, 400));
    await expect(fetchInstagramMediaInsights("m1", "tok", ["views"])).rejects.toThrow(/"code":10/);
  });
});
