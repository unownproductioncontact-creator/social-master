import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { servedContentHeaders, isServableMediaType } from "@/lib/media-served-type";
import { safeNextPath } from "@/lib/safe-next-path";
import { signupAccess } from "@/lib/signup-access";
import { clientIp } from "@/lib/client-ip";
import { readTextLimited } from "@/lib/mcp/http";
import { _resetRateLimitStoreForTests, checkRateLimit, isRateLimited, resetRateLimit } from "@/lib/rate-limit";

const storage = vi.hoisted(() => ({ enabled: false, type: "image/png" }));
vi.mock("@/lib/storage", () => ({
  mediaWorkerEnabled: () => storage.enabled,
  getObjectStream: async () => ({
    Body: { transformToWebStream: () => new Response("contenu").body },
    ContentType: storage.type,
    ContentLength: 7,
  }),
}));

async function getMedia() {
  const { GET } = await import("@/app/api/m/[...key]/route");
  return GET(new Request("http://localhost/api/m/media/u/x.jpg"), { params: Promise.resolve({ key: ["media", "u", "x.jpg"] }) });
}

describe("ancien proxy des médias /api/m", () => {
  it("404 quand le Worker sert les médias", async () => {
    storage.enabled = true;
    expect((await getMedia()).status).toBe(404);
    storage.enabled = false;
  });

  it("sert une image, mais un fichier HTML devient un téléchargement inerte", async () => {
    storage.type = "image/png";
    const image = await getMedia();
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("content-disposition")).toBe("inline");

    storage.type = "text/html; charset=utf-8";
    const html = await getMedia();
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toBe("attachment");
    expect(html.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("types servis : paramètres et casse ignorés, svg et type absent refusés", () => {
    expect(isServableMediaType("Image/JPEG; q=1")).toBe(true);
    expect(isServableMediaType("image/svg+xml")).toBe(false);
    expect(isServableMediaType(undefined)).toBe(false);
    expect(servedContentHeaders(null)["Content-Type"]).toBe("application/octet-stream");
  });
});

describe("safeNextPath", () => {
  it("garde un chemin de l'app avec sa requête", () => {
    expect(safeNextPath("/oauth/authorize?client_id=a&state=b%20c")).toBe("/oauth/authorize?client_id=a&state=b%20c");
    expect(safeNextPath("/dashboard")).toBe("/dashboard");
  });

  it("refuse toute adresse extérieure, même masquée par une tabulation ou une contre-oblique", () => {
    for (const value of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/.//evil.example", "https://evil.example", "", null]) {
      expect(safeNextPath(value)).toBeNull();
    }
  });
});

describe("inscription sur invitation", () => {
  it("fermée en production sans code, ouverte en local", () => {
    expect(signupAccess("x", { NODE_ENV: "production" })).toBe("closed");
    expect(signupAccess(null, { NODE_ENV: "production", SIGNUP_CODE: "  " })).toBe("closed");
    expect(signupAccess(null, { NODE_ENV: "development" })).toBe("open");
  });

  it("réservée à qui donne le bon code", () => {
    const env = { NODE_ENV: "production", SIGNUP_CODE: "bienvenue" };
    expect(signupAccess("bienvenue", env)).toBe("open");
    expect(signupAccess("autre", env)).toBe("wrong_code");
    expect(signupAccess(null, env)).toBe("wrong_code");
  });
});

describe("limites de fréquence", () => {
  beforeEach(() => _resetRateLimitStoreForTests());
  afterEach(() => _resetRateLimitStoreForTests());

  it("regarder ne compte pas ; seuls les échecs enregistrés bloquent ; la réussite remet à zéro", () => {
    const options = { max: 2, windowMs: 60_000 };
    for (let i = 0; i < 5; i++) expect(isRateLimited("k", options).allowed).toBe(true);
    checkRateLimit("k", options);
    expect(isRateLimited("k", options).allowed).toBe(true);
    checkRateLimit("k", options);
    expect(isRateLimited("k", options)).toMatchObject({ allowed: false });
    resetRateLimit("k");
    expect(isRateLimited("k", options).allowed).toBe(true);
  });

  it("IP : l'en-tête de Cloudflare prime sur X-Forwarded-For, que le visiteur peut remplir", () => {
    expect(clientIp(new Headers({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9, 2.2.2.2" }))).toBe("1.1.1.1");
    expect(clientIp(new Headers({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" }))).toBe("2.2.2.2");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});

describe("readTextLimited", () => {
  const post = (body: BodyInit) => new Request("http://localhost/", { method: "POST", body, duplex: "half" } as RequestInit);

  it("rend le texte sous la limite, null au-delà même sans taille annoncée", async () => {
    expect(await readTextLimited(post("é".repeat(5)), 10)).toBe("ééééé");
    expect(await readTextLimited(post("a".repeat(11)), 10)).toBeNull();
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode("abcd"));
        c.close();
      },
    });
    expect(await readTextLimited(post(stream), 10)).toBeNull();
  });
});

it("l'empreinte factice de connexion est un vrai calcul bcrypt (même coût qu'un compte existant)", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync("src/lib/actions/auth.ts", "utf8"));
  const hash = source.match(/DUMMY_HASH = "([^"]+)"/)?.[1] ?? "";
  expect(hash).toHaveLength(60);
  expect(bcrypt.getRounds(hash)).toBe(12);
});
