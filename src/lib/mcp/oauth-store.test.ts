import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { randomToken, sha256Hex } from "@/lib/mcp/oauth-core";
import { authenticateAccessToken, createAuthorizationCode, exchangeAuthorizationCode, refreshAccessToken } from "@/lib/mcp/oauth-store";

const EMAIL = "vitest-oauth-store@test.local";
const redirectUri = "http://127.0.0.1:5000/callback";
const codeVerifier = randomToken(48);
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
let userId: string;
let clientId: string;

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x", name: "Test" } })).id;
  clientId = (await db.oAuthClient.create({ data: { name: "vitest-oauth-store", redirectUris: [redirectUri] } })).id;
});
afterAll(async () => {
  await db.oAuthClient.deleteMany({ where: { id: clientId } });
  await db.user.deleteMany({ where: { email: EMAIL } });
});

async function connect() {
  const code = await createAuthorizationCode({ clientId, userId, redirectUri, codeChallenge });
  const exchange = () => exchangeAuthorizationCode({ code, clientId, redirectUri, codeVerifier });
  const tokens = await exchange();
  if ("error" in tokens) throw new Error(tokens.error);
  return { code, exchange, tokens };
}

describe("code d'autorisation réutilisé", () => {
  it("refusé, et l'accès obtenu avec ce code est coupé, même après un renouvellement ; les autres accès restent", async () => {
    const other = await connect();
    const { exchange, tokens } = await connect();
    const renewed = await refreshAccessToken({ refreshToken: tokens.refresh_token, clientId });
    if ("error" in renewed) throw new Error(renewed.error);
    expect(await authenticateAccessToken(renewed.access_token)).not.toBeNull();

    expect(await exchange()).toMatchObject({ error: "invalid_grant" });
    expect(await authenticateAccessToken(renewed.access_token)).toBeNull();
    expect(await refreshAccessToken({ refreshToken: renewed.refresh_token, clientId })).toMatchObject({ error: "invalid_grant" });
    expect(await authenticateAccessToken(other.tokens.access_token)).not.toBeNull();
  });

  it("code périmé présenté à nouveau (page de retour rechargée) : refusé sans rien couper", async () => {
    const { code, exchange, tokens } = await connect();
    await db.oAuthAuthCode.update({ where: { codeHash: sha256Hex(code) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await exchange()).toMatchObject({ error: "invalid_grant" });
    expect(await authenticateAccessToken(tokens.access_token)).not.toBeNull();
  });
});

describe("jeton de rafraîchissement déjà remplacé", () => {
  it("refusé, sans couper l'accès des autres sessions du même ordinateur", async () => {
    const { tokens } = await connect();
    const renewed = await refreshAccessToken({ refreshToken: tokens.refresh_token, clientId });
    if ("error" in renewed) throw new Error(renewed.error);
    expect(await refreshAccessToken({ refreshToken: tokens.refresh_token, clientId })).toMatchObject({ error: "invalid_grant" });
    expect(await authenticateAccessToken(renewed.access_token)).not.toBeNull();
    expect(await refreshAccessToken({ refreshToken: renewed.refresh_token, clientId })).toHaveProperty("access_token");
  });
});
