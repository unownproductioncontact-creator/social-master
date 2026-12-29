import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Streaming R2 mocké : aucune connexion R2 réelle. Le corps streamé n'est jamais consommé (fetch lui-même
// est mocké), on fournit juste un Body avec transformToWebStream(). `vi.mock` est hissé au-dessus des imports.
vi.mock("@/lib/storage", () => ({
  getObjectStream: vi.fn(async () => ({ Body: { transformToWebStream: () => new ReadableStream() } })),
  mediaWorkerPushConfig: vi.fn(() => null),
}));

import {
  buildYouTubeAuthorizeUrl,
  exchangeYouTubeCode,
  refreshYouTubeAccessToken,
  fetchYouTubeChannel,
  publishYouTubeShort,
  setYouTubeThumbnail,
  fetchYouTubeVideoSummary,
  deleteYouTubeVideo,
  unscheduleYouTubeVideo,
  fetchYouTubeVideoDetails,
  listYouTubeChannelVideos,
  updateYouTubeVideo,
} from "@/lib/providers/youtube";
import { classifyVideoEditError } from "@/lib/youtube-video-edit";
import { classifyThumbnailError } from "@/lib/youtube-thumbnail";
import { resolveYouTubeTitle, youtubeTitleFallback } from "@/lib/content-type";
import { getObjectStream, mediaWorkerPushConfig } from "@/lib/storage";

// Tests du provider YouTube avec `fetch` MOCKÉ (aucun token/réseau/R2 réel). Exercent le flux qui ne
// pourra tourner en vrai qu'une fois GOOGLE_CLIENT_ID/SECRET posés : OAuth (URL, échange, refresh),
// lecture de chaîne, et la séquence de publication resumable (init → Location → PUT streamé → id/URL).

type Recorded = { url: string; method: string; headers: Record<string, string>; body?: string };
let calls: Recorded[];

function res(
  body: unknown,
  init?: { ok?: boolean; status?: number; headers?: Record<string, string> }
): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    headers: new Headers(init?.headers ?? {}),
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      const h = init?.headers as Record<string, string> | undefined;
      if (h) for (const k of Object.keys(h)) headers[k] = h[k];
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers,
        // Le corps est soit une chaîne JSON (init resumable), soit des URLSearchParams (OAuth).
        body:
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof URLSearchParams
              ? init.body.toString()
              : undefined,
      });
      return handler(url, init);
    })
  );
}

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = "gci";
  process.env.GOOGLE_CLIENT_SECRET = "gcs";
  process.env.APP_URL = "https://social-master-jitq.onrender.com";
  calls = [];
  vi.mocked(getObjectStream).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAuth / chaîne", () => {
  it("URL d'autorisation : scopes séparés par ESPACES, offline + prompt=consent, redirect_uri", () => {
    const u = new URL(buildYouTubeAuthorizeUrl("stateXYZ"));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("client_id")).toBe("gci");
    expect(u.searchParams.get("response_type")).toBe("code");
    // Google veut les scopes séparés par des espaces (≠ TikTok/Instagram en virgules).
    // youtube.force-ssl (§39) : modifier une vidéo existante — youtube.upload ne le permet pas.
    expect(u.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl"
    );
    expect(u.searchParams.get("access_type")).toBe("offline");
    // select_account : choix du compte / de la chaîne à chaque connexion (plusieurs chaînes, §44).
    expect(u.searchParams.get("prompt")).toBe("select_account consent");
    expect(u.searchParams.get("include_granted_scopes")).toBe("true");
    expect(u.searchParams.get("state")).toBe("stateXYZ");
    expect(u.searchParams.get("redirect_uri")).toBe(
      "https://social-master-jitq.onrender.com/api/oauth/youtube/callback"
    );
  });

  it("échange de code : POST grant_type=authorization_code sur le token endpoint", async () => {
    mockFetch(() =>
      res({ access_token: "at", refresh_token: "rt", expires_in: 3599, scope: "s", token_type: "Bearer" })
    );
    const t = await exchangeYouTubeCode("code123");
    expect(t.access_token).toBe("at");
    expect(t.refresh_token).toBe("rt");

    const call = calls[0];
    expect(call.url).toBe("https://oauth2.googleapis.com/token");
    expect(call.method).toBe("POST");
    const params = new URLSearchParams(call.body);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("code123");
    expect(params.get("client_id")).toBe("gci");
    expect(params.get("client_secret")).toBe("gcs");
    expect(params.get("redirect_uri")).toBe(
      "https://social-master-jitq.onrender.com/api/oauth/youtube/callback"
    );
  });

  it("refresh : POST grant_type=refresh_token (Google ne fait PAS tourner le refresh token)", async () => {
    mockFetch(() => res({ access_token: "fresh", expires_in: 3599, scope: "s", token_type: "Bearer" }));
    const t = await refreshYouTubeAccessToken("my-refresh");
    expect(t.access_token).toBe("fresh");
    expect(t.refresh_token).toBeUndefined();

    const call = calls[0];
    expect(call.url).toBe("https://oauth2.googleapis.com/token");
    const params = new URLSearchParams(call.body);
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("refresh_token")).toBe("my-refresh");
  });

  it("channels.list mine=true : renvoie id, titre et miniature", async () => {
    mockFetch(() =>
      res({
        items: [
          {
            id: "UC_channel_123",
            snippet: { title: "Ma Chaîne", thumbnails: { default: { url: "https://yt/av.jpg" } } },
          },
        ],
      })
    );
    const ch = await fetchYouTubeChannel("token");
    expect(ch.id).toBe("UC_channel_123");
    expect(ch.title).toBe("Ma Chaîne");
    expect(ch.thumbnailUrl).toBe("https://yt/av.jpg");

    const call = calls[0];
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/youtube/v3/channels");
    expect(url.searchParams.get("part")).toBe("snippet");
    expect(url.searchParams.get("mine")).toBe("true");
    expect(call.headers.Authorization).toBe("Bearer token");
  });

  it("compte Google sans chaîne (items vide) → lève youtubeSignupRequired", async () => {
    mockFetch(() => res({ items: [] }));
    await expect(fetchYouTubeChannel("token")).rejects.toThrow(/youtubeSignupRequired/);
  });
});

describe("Publication d'un Short (resumable)", () => {
  it("init (Location) → PUT streamé depuis R2 → id + URL /shorts/", async () => {
    const sessionUrl =
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=ABC";
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && url.includes("uploadType=resumable")) {
        return res({}, { headers: { location: sessionUrl } });
      }
      if (method === "PUT") {
        return res({ id: "vid_123", status: { uploadStatus: "uploaded" } });
      }
      return res({}, { ok: false, status: 500 });
    });

    const r = await publishYouTubeShort({
      accessToken: "at",
      storageKey: "media/u/clip.mp4",
      videoSizeBytes: 1000,
      title: "Mon Short",
      description: "desc\n\n#a #b",
      audioLanguage: "fr",
      contentType: "video/mp4",
    });

    expect(r.platformPostId).toBe("vid_123");
    expect(r.platformPostUrl).toBe("https://www.youtube.com/shorts/vid_123");

    // 1) init : query params, headers X-Upload-Content-*, body snippet + status (public, kids=false).
    const init = calls.find((c) => c.method === "POST")!;
    const initUrl = new URL(init.url);
    expect(initUrl.origin + initUrl.pathname).toBe("https://www.googleapis.com/upload/youtube/v3/videos");
    expect(initUrl.searchParams.get("uploadType")).toBe("resumable");
    expect(initUrl.searchParams.get("part")).toBe("snippet,status");
    expect(init.headers["X-Upload-Content-Length"]).toBe("1000");
    expect(init.headers["X-Upload-Content-Type"]).toBe("video/mp4");
    expect(init.headers.Authorization).toBe("Bearer at");
    const initBody = JSON.parse(init.body!);
    expect(initBody.snippet.title).toBe("Mon Short");
    // La description reprend EXACTEMENT le `caption` composé par le worker (légende + hashtags).
    expect(initBody.snippet.description).toBe("desc\n\n#a #b");
    expect(initBody.snippet.defaultAudioLanguage).toBe("fr");
    expect(initBody.status.privacyStatus).toBe("public");
    expect(initBody.status.selfDeclaredMadeForKids).toBe(false);

    // 2) PUT vers l'URL de session : Content-Range couvrant tout le fichier, binaire streamé depuis R2.
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe(sessionUrl);
    expect(put.headers["Content-Range"]).toBe("bytes 0-999/1000");
    expect(put.headers["Content-Length"]).toBe("1000");
    expect(vi.mocked(getObjectStream)).toHaveBeenCalledWith("media/u/clip.mp4");
  });

  it("Worker Cloudflare configuré : Render ouvre la session, le Worker pousse le fichier (§36)", async () => {
    vi.mocked(mediaWorkerPushConfig).mockReturnValueOnce({ url: "https://w.example.dev", secret: "push-s" });
    const sessionUrl = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=W";
    mockFetch((url, init) => {
      if (url.includes("uploadType=resumable") && init?.method === "POST" && !url.includes("upload_id")) {
        return res({}, { headers: { location: sessionUrl } });
      }
      if (url === "https://w.example.dev/push") {
        return res({ status: 200, body: JSON.stringify({ id: "vid_w" }), bytes: 1000 });
      }
      return res({}, { ok: false, status: 500 });
    });

    const r = await publishYouTubeShort({
      accessToken: "at",
      storageKey: "media/u/clip.mp4",
      videoSizeBytes: 1000,
      title: "t",
      description: "d",
      contentType: "video/mp4",
    });

    expect(r.platformPostId).toBe("vid_w");
    const push = calls.find((c) => c.url === "https://w.example.dev/push")!;
    expect(push.headers.Authorization).toBe("Bearer push-s");
    const body = JSON.parse(push.body!);
    expect(body).toMatchObject({ key: "media/u/clip.mp4", url: sessionUrl, method: "PUT" });
    expect(body.headers["Content-Range"]).toBe("bytes 0-999/1000");
    // Aucun PUT direct depuis Render, aucune lecture R2 côté Render.
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(vi.mocked(getObjectStream)).not.toHaveBeenCalled();
  });

  it("langue non réglée sur la chaîne : rien n'est déclaré, plutôt qu'une langue fausse (§47)", async () => {
    mockFetch((_url, init) =>
      init?.method === "POST"
        ? res({}, { headers: { location: "https://www.googleapis.com/upload/x?upload_id=1" } })
        : res({ id: "vid_1" })
    );
    await publishYouTubeShort({
      accessToken: "at",
      storageKey: "k",
      videoSizeBytes: 10,
      title: "t",
      description: "d",
      audioLanguage: null,
    });
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!).snippet).toEqual({ title: "t", description: "d" });
  });

  it("Worker : un refus YouTube garde le format d'erreur de l'envoi direct", async () => {
    vi.mocked(mediaWorkerPushConfig).mockReturnValueOnce({ url: "https://w.example.dev", secret: "s" });
    mockFetch((url) => {
      if (url === "https://w.example.dev/push") {
        return res({ status: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}', bytes: 10 });
      }
      return res({}, { headers: { location: "https://www.googleapis.com/upload/x?upload_id=1" } });
    });
    await expect(
      publishYouTubeShort({ accessToken: "at", storageKey: "k", videoSizeBytes: 10, title: "t", description: "d" })
    ).rejects.toThrow(/Envoi de la vidéo YouTube échoué \(403\).*quotaExceeded/);
  });

  it("tronque défensivement titre (≤100) et description (≤5000) ; MIME fallback video/*", async () => {
    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") return res({}, { headers: { location: "https://upload.session/abc" } });
      return res({ id: "v" });
    });

    await publishYouTubeShort({
      accessToken: "at",
      storageKey: "k",
      videoSizeBytes: 10,
      title: "T".repeat(150),
      description: "D".repeat(6000),
      // contentType omis → fallback video/*
    });

    const init = calls.find((c) => c.method === "POST")!;
    expect(init.headers["X-Upload-Content-Type"]).toBe("video/*");
    const initBody = JSON.parse(init.body!);
    expect(initBody.snippet.title).toHaveLength(100);
    expect(initBody.snippet.description).toHaveLength(5000);
  });

  it("échec d'init (403 quota) : propage le corps d'erreur brut (classifiable en aval)", async () => {
    mockFetch(() =>
      res(
        { error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded" }], status: "PERMISSION_DENIED" } },
        { ok: false, status: 403 }
      )
    );
    await expect(
      publishYouTubeShort({ accessToken: "at", storageKey: "k", videoSizeBytes: 10, title: "t", description: "d" })
    ).rejects.toThrow(/quotaExceeded/);
  });

  it("init sans header Location → erreur explicite (pas d'upload à l'aveugle)", async () => {
    mockFetch(() => res({}, { headers: {} }));
    await expect(
      publishYouTubeShort({ accessToken: "at", storageKey: "k", videoSizeBytes: 10, title: "t", description: "d" })
    ).rejects.toThrow(/Location/);
  });
});

describe("titre YouTube — helpers canoniques de @/lib/content-type (contrat partagé UI/worker)", () => {
  it("youtubeTitleFallback : première ligne de la légende, coupée à 100 caractères", () => {
    expect(youtubeTitleFallback("Titre génial\nligne 2\n#tag")).toBe("Titre génial");
    expect(youtubeTitleFallback("X".repeat(200))).toHaveLength(100);
  });

  it("resolveYouTubeTitle : titre explicite prioritaire, sinon repli légende, sinon 'Short' (jamais vide)", () => {
    expect(resolveYouTubeTitle("  Mon titre  ", "légende")).toBe("Mon titre");
    expect(resolveYouTubeTitle(undefined, "Première ligne\n#tags")).toBe("Première ligne");
    expect(resolveYouTubeTitle("", "")).toBe("Short");
    expect(resolveYouTubeTitle(null, "   \n  ")).toBe("Short");
  });
});

describe("Miniature personnalisée et lecture de la vidéo (§37)", () => {
  it("visibilité non répertoriée transmise à l'initialisation de l'envoi", async () => {
    mockFetch((url, init) =>
      (init?.method ?? "GET") === "POST"
        ? res({}, { headers: { location: "https://upload.example/session" } })
        : res({ id: "vid_unlisted" })
    );
    await publishYouTubeShort({
      accessToken: "at",
      storageKey: "media/u/clip.mp4",
      videoSizeBytes: 10,
      title: "Essai",
      description: "d",
      contentType: "video/mp4",
      privacyStatus: "unlisted",
    });
    const init = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(init.body!).status.privacyStatus).toBe("unlisted");
  });

  it("thumbnails.set : POST en upload simple, image dans le corps, URLs des miniatures renvoyées", async () => {
    let sentBody: unknown;
    mockFetch((_url, init) => {
      sentBody = init?.body;
      return res({
        kind: "youtube#thumbnailSetResponse",
        items: [
          {
            default: { url: "https://i.ytimg.com/vi/vid_1/default.jpg", width: 120, height: 90 },
            maxres: { url: "https://i.ytimg.com/vi/vid_1/maxresdefault.jpg", width: 1280, height: 720 },
          },
        ],
      });
    });
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const urls = await setYouTubeThumbnail("at", "vid_1", { data: image, contentType: "image/jpeg" });

    expect(urls).toEqual({
      default: "https://i.ytimg.com/vi/vid_1/default.jpg",
      maxres: "https://i.ytimg.com/vi/vid_1/maxresdefault.jpg",
    });
    const call = calls[0];
    const url = new URL(call.url);
    expect(call.method).toBe("POST");
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/upload/youtube/v3/thumbnails/set");
    expect(url.searchParams.get("videoId")).toBe("vid_1");
    expect(url.searchParams.get("uploadType")).toBe("media");
    expect(call.headers.Authorization).toBe("Bearer at");
    expect(call.headers["Content-Type"]).toBe("image/jpeg");
    expect(Buffer.from(sentBody as Uint8Array)).toEqual(image);
  });

  it("refus 403 : erreur au format attendu par classifyThumbnailError", async () => {
    mockFetch(() =>
      res(
        { error: { code: 403, message: "The authenticated user doesn't have permissions to upload and set custom video thumbnails.", errors: [{ reason: "forbidden" }] } },
        { ok: false, status: 403 }
      )
    );
    const err = await setYouTubeThumbnail("at", "vid_1", { data: Buffer.from([1]), contentType: "image/png" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^Miniature YouTube refusée \(403\): /);
    // Message « doesn't have permissions… » → refus propre au compte (§37).
    expect(classifyThumbnailError(err).code).toBe("yt_thumb_not_allowed");
  });

  it("videos.list part=snippet,status : visibilité + miniatures servies ; null si la vidéo n'existe plus", async () => {
    mockFetch(() =>
      res({
        items: [
          {
            snippet: { thumbnails: { high: { url: "https://i.ytimg.com/vi/vid_1/hqdefault.jpg" } } },
            status: { privacyStatus: "unlisted", uploadStatus: "processed" },
          },
        ],
      })
    );
    expect(await fetchYouTubeVideoSummary("at", "vid_1")).toEqual({
      privacyStatus: "unlisted",
      uploadStatus: "processed",
      thumbnails: { high: "https://i.ytimg.com/vi/vid_1/hqdefault.jpg" },
    });
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/youtube/v3/videos");
    expect(url.searchParams.get("part")).toBe("snippet,status");
    expect(url.searchParams.get("id")).toBe("vid_1");

    calls = [];
    mockFetch(() => res({ items: [] }));
    expect(await fetchYouTubeVideoSummary("at", "gone")).toBeNull();
  });
});

describe("Programmation native (§38)", () => {
  it("publishAt : vidéo envoyée en PRIVÉ avec la date de publication en ISO", async () => {
    mockFetch((url, init) =>
      (init?.method ?? "GET") === "POST"
        ? res({}, { headers: { location: "https://upload.example/session" } })
        : res({ id: "vid_sched" })
    );
    const at = new Date("2026-10-14T16:00:00Z");
    await publishYouTubeShort({
      accessToken: "at",
      storageKey: "media/u/clip.mp4",
      videoSizeBytes: 10,
      title: "Programmé",
      description: "d",
      contentType: "video/mp4",
      privacyStatus: "public",
      publishAt: at,
    });
    const status = JSON.parse(calls.find((c) => c.method === "POST")!.body!).status;
    expect(status).toEqual({ privacyStatus: "private", publishAt: "2026-10-14T16:00:00.000Z", selfDeclaredMadeForKids: false });
  });

  it("annulation : DELETE videos?id= ; 404 (déjà absente) n'est pas une erreur", async () => {
    mockFetch(() => res("", { status: 204 }));
    await deleteYouTubeVideo("at", "vid_sched");
    const url = new URL(calls[0].url);
    expect(calls[0].method).toBe("DELETE");
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/youtube/v3/videos");
    expect(url.searchParams.get("id")).toBe("vid_sched");

    mockFetch(() => res({ error: { code: 404 } }, { ok: false, status: 404 }));
    await expect(deleteYouTubeVideo("at", "gone")).resolves.toBeUndefined();
    mockFetch(() => res({ error: { code: 403 } }, { ok: false, status: 403 }));
    await expect(deleteYouTubeVideo("at", "x")).rejects.toThrow(/\(403\)/);
  });

  it("repli : videos.update part=status → privée SANS date (publishAt retiré)", async () => {
    mockFetch(() => res({ id: "vid_sched" }));
    await unscheduleYouTubeVideo("at", "vid_sched");
    const call = calls[0];
    expect(call.method).toBe("PUT");
    expect(new URL(call.url).searchParams.get("part")).toBe("status");
    expect(JSON.parse(call.body!)).toEqual({ id: "vid_sched", status: { privacyStatus: "private", selfDeclaredMadeForKids: false } });
  });
});

describe("Modification d'une vidéo existante (§39)", () => {
  const resource = {
    id: "vid_edit",
    snippet: { channelId: "UC1", title: "Titre", description: "Desc", tags: ["pokemon"], categoryId: "20", publishedAt: "2026-10-15T16:00:00Z" },
    status: { privacyStatus: "public", uploadStatus: "processed", embeddable: true, license: "youtube", publicStatsViewable: true },
    contentDetails: { duration: "PT58S" },
  };

  it("lecture complète : videos.list part=snippet,status,contentDetails ; absente → null ; erreur → code HTTP", async () => {
    mockFetch(() => res({ items: [resource] }));
    const details = await fetchYouTubeVideoDetails("at", "vid_edit");
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/youtube/v3/videos");
    expect(url.searchParams.get("part")).toBe("snippet,status,contentDetails");
    expect(url.searchParams.get("id")).toBe("vid_edit");
    expect(calls[0].headers.Authorization).toBe("Bearer at");
    expect(details).toMatchObject({ id: "vid_edit", channelId: "UC1", title: "Titre", tags: ["pokemon"], durationSec: 58 });

    mockFetch(() => res({ items: [] }));
    expect(await fetchYouTubeVideoDetails("at", "gone")).toBeNull();
    mockFetch(() => res({ error: { code: 401 } }, { ok: false, status: 401 }));
    await expect(fetchYouTubeVideoDetails("at", "x")).rejects.toThrow(/\(401\)/);
  });

  it("vidéos de la chaîne : playlist « uploads » → identifiants → détails, dans l'ordre de la playlist", async () => {
    mockFetch((url) => {
      if (url.includes("/channels")) return res({ items: [{ contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] });
      if (url.includes("/playlistItems")) {
        return res({ items: [{ contentDetails: { videoId: "new_vid" } }, { contentDetails: { videoId: "old_vid" } }] });
      }
      return res({ items: [{ ...resource, id: "old_vid" }, { ...resource, id: "new_vid" }] });
    });
    const videos = await listYouTubeChannelVideos("at", 15);
    expect(videos.map((v) => v.id)).toEqual(["new_vid", "old_vid"]);
    expect(new URL(calls[0].url).searchParams.get("mine")).toBe("true");
    expect(new URL(calls[1].url).searchParams.get("playlistId")).toBe("UU1");
    expect(new URL(calls[1].url).searchParams.get("maxResults")).toBe("15");
    expect(new URL(calls[2].url).searchParams.get("id")).toBe("new_vid,old_vid");

    mockFetch(() => res({ items: [{}] }));
    expect(await listYouTubeChannelVideos("at", 5)).toEqual([]);
  });

  it("videos.update : PUT part=… avec le corps préparé ; refus → erreur classable", async () => {
    mockFetch(() => res({ id: "vid_edit", snippet: { title: "Nouveau" } }));
    const body = { id: "vid_edit", snippet: { title: "Nouveau", description: "Desc", categoryId: "20" } };
    expect(await updateYouTubeVideo("at", ["snippet"], body)).toEqual({ id: "vid_edit", snippet: { title: "Nouveau" } });
    expect(calls[0].method).toBe("PUT");
    expect(new URL(calls[0].url).searchParams.get("part")).toBe("snippet");
    expect(calls[0].headers["Content-Type"]).toBe("application/json; charset=UTF-8");
    expect(JSON.parse(calls[0].body!)).toEqual(body);

    mockFetch(() =>
      res(
        { error: { code: 403, message: "Request had insufficient authentication scopes.", errors: [{ reason: "insufficientPermissions" }] } },
        { ok: false, status: 403 }
      )
    );
    const err = await updateYouTubeVideo("at", ["status"], { id: "x", status: {} }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Modification de la vidéo YouTube refusée \(403\)/);
    expect(classifyVideoEditError(err).code).toBe("yt_edit_scope");
  });
});
