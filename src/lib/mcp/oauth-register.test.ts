import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { POST } from "@/app/api/oauth/mcp/register/route";
import { _resetRateLimitStoreForTests } from "@/lib/rate-limit";
import { purgeExpiredOAuth } from "@/lib/mcp/oauth-store";
import { validateAuthorizeRequest } from "@/lib/mcp/authorize-request";

const EMAIL = "vitest-oauth-register@test.local";
const DAY = 24 * 60 * 60 * 1000;
let userId: string;

const register = (body: unknown, ip = "1.1.1.1") =>
  POST(
    new NextRequest("http://localhost/api/oauth/mcp/register", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  await db.oAuthClient.deleteMany({});
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x", name: "Test" } })).id;
});
afterAll(async () => {
  await db.oAuthClient.deleteMany({});
  await db.user.deleteMany({ where: { email: EMAIL } });
});
beforeEach(() => _resetRateLimitStoreForTests());

describe("enregistrement d'un client OAuth", () => {
  it("accepte claude.ai et une application locale", async () => {
    expect((await register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })).status).toBe(201);
    expect((await register({ redirect_uris: ["http://127.0.0.1:5000/callback"] })).status).toBe(201);
  });

  it("refuse un autre site, un corps trop gros, un corps qui n'est pas un objet", async () => {
    expect((await register({ client_name: "Claude", redirect_uris: ["https://evil.example/cb"] })).status).toBe(400);
    expect((await register({ client_name: "x".repeat(20_000), redirect_uris: ["https://claude.ai/cb"] })).status).toBe(413);
    expect((await register("null")).status).toBe(400);
    expect((await register("pas du json")).status).toBe(400);
  });

  it("limite commune même quand l'IP change à chaque requête", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 101; i++) statuses.push((await register("{}", `10.0.0.${i}`)).status);
    expect(statuses[99]).toBe(400);
    expect(statuses[100]).toBe(429);
  });
});

describe("page d'autorisation", () => {
  it("refuse un client enregistré AVANT la liste des sites autorisés", async () => {
    const old = await db.oAuthClient.create({ data: { name: "Claude", redirectUris: ["https://evil.example/cb"] } });
    const result = await validateAuthorizeRequest({
      response_type: "code",
      client_id: old.id,
      redirect_uri: "https://evil.example/cb",
      code_challenge: "x",
      code_challenge_method: "S256",
    });
    expect(result).toMatchObject({ ok: false, fatal: expect.stringContaining("non autorisé") });
  });
});

describe("purgeExpiredOAuth", () => {
  it("retire codes expirés et clients jamais aboutis ; garde un client qui a servi, même révoqué récemment", async () => {
    await db.oAuthClient.deleteMany({});
    const now = new Date();
    const old = new Date(now.getTime() - 3 * DAY);
    const make = (name: string, createdAt = old) => db.oAuthClient.create({ data: { name, redirectUris: [], createdAt } });
    const [unused, fresh, used, dead] = [await make("jamais utilisé"), await make("récent", now), await make("révoqué"), await make("mort")];
    const token = (clientId: string, n: string, refreshExpiresAt: Date, revokedAt: Date | null) =>
      db.oAuthToken.create({
        data: { clientId, userId, accessTokenHash: `a${n}`, refreshTokenHash: `r${n}`, accessExpiresAt: old, refreshExpiresAt, revokedAt },
      });
    await token(used.id, "1", new Date(now.getTime() + DAY), old);
    await token(dead.id, "2", new Date(now.getTime() - 200 * DAY), null);
    await db.oAuthAuthCode.create({
      data: { codeHash: "c1", clientId: unused.id, userId, redirectUri: "", codeChallenge: "", expiresAt: old },
    });

    expect(await purgeExpiredOAuth(now)).toEqual({ codes: 1, tokens: 1, clients: 2 });
    const left = (await db.oAuthClient.findMany()).map((c) => c.id).sort();
    expect(left).toEqual([fresh.id, used.id].sort());
  });
});
