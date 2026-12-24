// Sessions révocables et changement de mot de passe : vraies requêtes contre la base locale, seuls le cookie
// et les redirections de Next sont simulés.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

const { db } = await import("@/lib/db");
const { createSession } = await import("@/lib/session");
const { verifySession, getOptionalSession, getCurrentUser } = await import("@/lib/dal");
const { changePassword, signOutEverywhere } = await import("@/lib/actions/account");
const { login } = await import("@/lib/actions/auth");
const { GET: expiredSession } = await import("@/app/api/session/expired/route");
const { _resetRateLimitStoreForTests } = await import("@/lib/rate-limit");

const EMAIL = "vitest-session-version@test.local";
const PASSWORD = "ancienMotDePasse1";
const passwordHash = bcrypt.hashSync(PASSWORD, 4);
let userId: string;

/** Joue `run` avec le cookie d'un autre appareil, puis remet celui de l'appareil courant. */
async function asOtherDevice<T>(cookie: string, run: () => Promise<T>): Promise<T> {
  const current = jar.get("session");
  jar.set("session", cookie);
  try {
    return await run();
  } finally {
    if (current) jar.set("session", current);
  }
}

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, name: "Vitest", passwordHash } })).id;
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  await db.oAuthClient.deleteMany({ where: { name: "vitest-session-version" } });
  await db.$disconnect();
});
beforeEach(async () => {
  _resetRateLimitStoreForTests();
  await db.user.update({ where: { id: userId }, data: { passwordHash, sessionVersion: 0 } });
  jar.clear();
  await createSession(userId, 0);
});

const change = (extra: Partial<Parameters<typeof changePassword>[0]> = {}) =>
  changePassword({ currentPassword: PASSWORD, newPassword: "nouveauMotDePasse2", revokeClaude: false, ...extra });

describe("version de session", () => {
  it("un cookie d'avant la mise à jour (sans version) reste valable", async () => {
    const old = await new SignJWT({ userId })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("30d")
      .sign(new TextEncoder().encode(process.env.AUTH_SECRET));
    jar.set("session", old);
    expect(await verifySession()).toEqual({ isAuth: true, userId });
    expect(await getOptionalSession()).toEqual({ userId });
    expect((await getCurrentUser())?.email).toBe(EMAIL);
  });

  it("« Déconnecter partout » coupe les autres appareils, pas celui utilisé", async () => {
    const other = jar.get("session")!;
    expect(await signOutEverywhere({ revokeClaude: false })).toEqual({});
    expect((await verifySession()).userId).toBe(userId);

    await asOtherDevice(other, async () => {
      expect(await getOptionalSession()).toBeNull();
      // Pas /login directement : le proxy, qui ne lit pas la base, renverrait vers /dashboard en boucle.
      await expect(verifySession()).rejects.toThrow("REDIRECT /api/session/expired");
      await expect(expiredSession()).rejects.toThrow("REDIRECT /login");
      expect(jar.has("session")).toBe(false);
    });
  });

  it("la route de fin de session ne déconnecte pas une session encore valable", async () => {
    await expect(expiredSession()).rejects.toThrow("REDIRECT /login");
    expect(jar.has("session")).toBe(true);
  });

  it("sans cookie : page de connexion", async () => {
    jar.clear();
    await expect(verifySession()).rejects.toThrow("REDIRECT /login");
  });
});

describe("changement de mot de passe", () => {
  it("remplace le mot de passe, coupe les autres appareils et garde celui-ci connecté", async () => {
    const other = jar.get("session")!;
    expect(await change()).toEqual({});
    expect((await verifySession()).userId).toBe(userId);
    await asOtherDevice(other, async () => expect(await getOptionalSession()).toBeNull());

    // La connexion suivante part de la nouvelle version, avec le nouveau mot de passe seulement.
    jar.clear();
    const form = (password: string) => {
      const data = new FormData();
      data.set("email", EMAIL);
      data.set("password", password);
      return data;
    };
    expect(await login(undefined, form(PASSWORD))).toEqual({ message: "Email ou mot de passe incorrect." });
    await expect(login(undefined, form("nouveauMotDePasse2"))).rejects.toThrow("REDIRECT /dashboard");
    expect((await verifySession()).userId).toBe(userId);
  });

  it("refuse un mauvais mot de passe actuel, un nouveau trop faible ou identique : rien ne change", async () => {
    expect((await change({ currentPassword: "faux" })).error).toBe("Mot de passe actuel incorrect.");
    expect((await change({ newPassword: "court1" })).error).toBe("8 caractères minimum.");
    expect((await change({ newPassword: "sanschiffre" })).error).toBe("Doit contenir au moins un chiffre.");
    expect((await change({ newPassword: PASSWORD })).error).toContain("différent");
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.passwordHash).toBe(passwordHash);
    expect(user.sessionVersion).toBe(0);
  });

  it("bloque après 8 essais, même avec le bon mot de passe ensuite", async () => {
    await Promise.all(Array.from({ length: 8 }, () => change({ currentPassword: "faux" })));
    expect((await change()).error).toMatch(/^Trop de tentatives/);
  });

  it("ne coupe les accès Claude que si la case est cochée", async () => {
    const client = await db.oAuthClient.create({ data: { name: "vitest-session-version", redirectUris: [] } });
    const later = new Date(Date.now() + 3_600_000);
    const token = await db.oAuthToken.create({
      data: { clientId: client.id, userId, accessTokenHash: `a-${userId}`, refreshTokenHash: `r-${userId}`, accessExpiresAt: later, refreshExpiresAt: later },
    });
    await db.oAuthAuthCode.create({
      data: { codeHash: `c-${userId}`, clientId: client.id, userId, redirectUri: "http://localhost", codeChallenge: "x", expiresAt: later },
    });
    const revokedAt = async () => (await db.oAuthToken.findUniqueOrThrow({ where: { id: token.id } })).revokedAt;

    await signOutEverywhere({ revokeClaude: false });
    expect(await revokedAt()).toBeNull();
    await signOutEverywhere({ revokeClaude: true });
    expect(await revokedAt()).not.toBeNull();
    expect(await db.oAuthAuthCode.count({ where: { userId } })).toBe(0);
  });
});
