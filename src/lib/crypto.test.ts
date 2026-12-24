import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { decryptWith, encryptWith, parseKey, reencryptTokens } from "../../scripts/reencrypt-tokens.mjs";
import { connect } from "../../scripts/lib/pg.mjs";

const OLD = randomBytes(32).toString("base64");
const NEW = randomBytes(32).toString("base64");
const saved = { key: process.env.TOKEN_ENCRYPTION_KEY, previous: process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS };

function setKeys(current: string, previous?: string) {
  process.env.TOKEN_ENCRYPTION_KEY = current;
  if (previous) process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previous;
  else delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
}

beforeEach(() => setKeys(OLD));
afterAll(() => {
  if (saved.key) process.env.TOKEN_ENCRYPTION_KEY = saved.key;
  if (saved.previous) process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = saved.previous;
  else delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});

describe("chiffrement des jetons", () => {
  it("lit les valeurs enregistrées par les versions précédentes de l'app", () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(OLD, "base64"), iv);
    const body = Buffer.concat([cipher.update("jeton-é", "utf8"), cipher.final()]);
    const stored = [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(":");
    expect(decryptToken(stored)).toBe("jeton-é");
  });

  it("hors changement de clé, garde l'ancien format : un retour à la version d'avant reste possible", () => {
    const stored = encryptToken("jeton");
    expect(stored.split(":")).toHaveLength(3);
    expect(decryptToken(stored)).toBe("jeton");
  });

  it("pendant un changement de clé, lit l'ancienne et écrit avec la nouvelle, marquée", () => {
    const before = encryptToken("ancien jeton");
    setKeys(NEW, OLD);
    expect(decryptToken(before)).toBe("ancien jeton");
    const after = encryptToken("nouveau jeton");
    expect(after).toMatch(/^v2:/);

    // Changement terminé : l'ancienne clé est retirée, les valeurs marquées restent lisibles.
    setKeys(NEW);
    expect(decryptToken(after)).toBe("nouveau jeton");
    expect(() => decryptToken(before)).toThrow();
  });

  it("refuse une valeur modifiée ou une ancienne clé mal copiée", () => {
    const stored = encryptToken("jeton");
    expect(() => decryptToken(stored.slice(0, -4) + "AAAA")).toThrow();
    expect(() => decryptToken("pas chiffré")).toThrow();
    setKeys(NEW, "abc");
    expect(() => decryptToken(stored)).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS/);
  });
});

describe("script de rechiffrement", () => {
  const keys = { current: parseKey(NEW, "x"), previous: parseKey(OLD, "x") };

  it("même format que l'app, dans les deux sens", () => {
    expect(decryptWith(keys.previous, encryptToken("a"))).toBe("a");
    setKeys(NEW);
    expect(decryptToken(encryptWith(keys.current, "b"))).toBe("b");
    expect(() => parseKey(undefined, "TOKEN_ENCRYPTION_KEY")).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it("à blanc n'écrit rien ; --apply rechiffre, une seconde passe ne trouve plus rien à faire", async () => {
    const EMAIL = "vitest-reencrypt@test.local";
    await db.user.deleteMany({ where: { email: EMAIL } });
    const { id: userId } = await db.user.create({ data: { email: EMAIL, passwordHash: "x" } });
    const account = await db.socialAccount.create({
      data: { userId, platform: "TIKTOK", platformAccountId: "vitest-reencrypt", username: "vitest-reencrypt", accessTokenEnc: encryptToken("acces"), refreshTokenEnc: encryptToken("refresh") },
    });
    const read = () => db.socialAccount.findUniqueOrThrow({ where: { id: account.id } });
    const client = await connect(process.env.DATABASE_URL, "DATABASE_URL");
    try {
      const others = (await reencryptTokens(client, { ...keys, apply: false })).unreadable.filter((u) => !u.includes("vitest-reencrypt"));
      expect((await reencryptTokens(client, { ...keys, apply: false })).changed).toBe(2);
      expect((await read()).accessTokenEnc).toBe(account.accessTokenEnc);

      expect(await reencryptTokens(client, { ...keys, apply: true })).toEqual({ ok: 0, changed: 2, skipped: 0, unreadable: others });
      expect(await reencryptTokens(client, { ...keys, apply: true })).toEqual({ ok: 2, changed: 0, skipped: 0, unreadable: others });
      setKeys(NEW);
      const after = await read();
      expect([decryptToken(after.accessTokenEnc), decryptToken(after.refreshTokenEnc!)]).toEqual(["acces", "refresh"]);
    } finally {
      await client.end();
      await db.user.deleteMany({ where: { email: EMAIL } });
      await db.$disconnect();
    }
  });
});
