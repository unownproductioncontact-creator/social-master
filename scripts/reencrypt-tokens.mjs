#!/usr/bin/env node
// Changement de clé de chiffrement : réécrit avec TOKEN_ENCRYPTION_KEY les jetons encore chiffrés avec
// TOKEN_ENCRYPTION_KEY_PREVIOUS. Marche à suivre complète : docs/exploitation.md.
//
// Usage : DATABASE_URL="…" TOKEN_ENCRYPTION_KEY="nouvelle" TOKEN_ENCRYPTION_KEY_PREVIOUS="ancienne" \
//         node scripts/reencrypt-tokens.mjs            → à blanc : compte, n'écrit rien
//         node scripts/reencrypt-tokens.mjs --apply    → écrit
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { connect, databaseLabel, runAsScript } from "./lib/pg.mjs";

// Même format que src/lib/crypto.ts (que ce script ne peut pas importer hors de Next) : un test vérifie que
// chacun relit ce que l'autre écrit.
const PREFIX = "v2:";

export function parseKey(value, name) {
  const key = Buffer.from(value ?? "", "base64");
  if (key.length !== 32) throw new Error(`${name} absente ou invalide (32 octets en base64 attendus).`);
  return key;
}

export function decryptWith(key, stored) {
  const parts = (stored.startsWith(PREFIX) ? stored.slice(PREFIX.length) : stored).split(":");
  if (parts.length !== 3) return null;
  const [iv, tag, text] = parts.map((part) => Buffer.from(part, "base64"));
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(text), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function encryptWith(key, text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(":");
}

/**
 * N'écrit que si `apply`.
 * @returns {Promise<{ ok: number, changed: number, skipped: number, unreadable: string[] }>}
 */
export async function reencryptTokens(client, { current, previous, apply }) {
  const report = /** @type {{ ok: number, changed: number, skipped: number, unreadable: string[] }} */ ({ ok: 0, changed: 0, skipped: 0, unreadable: [] });
  const { rows } = await client.query(
    `SELECT id, platform, username, "accessTokenEnc", "refreshTokenEnc" FROM social_accounts ORDER BY id`
  );
  for (const account of rows) {
    for (const column of ["accessTokenEnc", "refreshTokenEnc"]) {
      const stored = account[column];
      if (stored === null) continue;
      if (decryptWith(current, stored) !== null) {
        report.ok += 1;
        continue;
      }
      const text = decryptWith(previous, stored);
      if (text === null) {
        report.unreadable.push(`${account.platform} @${account.username} (${column})`);
        continue;
      }
      if (!apply) {
        report.changed += 1;
        continue;
      }
      // Condition sur l'ancienne valeur : un jeton renouvelé par l'app entre-temps n'est jamais écrasé.
      const result = await client.query(
        `UPDATE social_accounts SET "${column}" = $1 WHERE id = $2 AND "${column}" = $3`,
        [encryptWith(current, text), account.id, stored]
      );
      if (result.rowCount === 1) report.changed += 1;
      else report.skipped += 1;
    }
  }
  return report;
}

await runAsScript(import.meta.url, async () => {
  const apply = process.argv.includes("--apply");
  const current = parseKey(process.env.TOKEN_ENCRYPTION_KEY, "TOKEN_ENCRYPTION_KEY");
  const previous = parseKey(process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS, "TOKEN_ENCRYPTION_KEY_PREVIOUS");

  const client = await connect(process.env.DATABASE_URL, "DATABASE_URL");
  try {
    const report = await reencryptTokens(client, { current, previous, apply });
    console.log(`Base ${databaseLabel(process.env.DATABASE_URL)}`);
    console.log(`  déjà avec la clé actuelle : ${report.ok}`);
    console.log(`  ${apply ? "rechiffrés" : "à rechiffrer"} : ${report.changed}`);
    if (report.skipped) console.log(`  renouvelés par l'app pendant le passage : ${report.skipped} (relancez pour contrôler)`);
    if (report.unreadable.length) {
      console.log(`  illisibles avec les deux clés, comptes à reconnecter :\n    ${report.unreadable.join("\n    ")}`);
    }
    if (!apply && report.changed) console.log("Rien n'a été écrit. Ajoutez --apply pour rechiffrer.");
  } finally {
    await client.end();
  }
});
