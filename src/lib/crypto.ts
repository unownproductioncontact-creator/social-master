import "server-only";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

/**
 * Marque des valeurs écrites pendant un changement de clé (TOKEN_ENCRYPTION_KEY_PREVIOUS posée). Hors
 * changement de clé on écrit l'ancien format, sans marque : une version antérieure de l'app, vers laquelle on
 * reviendrait après une panne, ne sait lire que lui. Marche à suivre : docs/exploitation.md. Même format dans
 * scripts/reencrypt-tokens.mjs.
 */
const VERSION_PREFIX = "v2:";

function readKey(name: "TOKEN_ENCRYPTION_KEY" | "TOKEN_ENCRYPTION_KEY_PREVIOUS"): Buffer | null {
  const secret = process.env[name];
  if (!secret) return null;
  const key = Buffer.from(secret, "base64");
  if (key.length !== 32) {
    throw new Error(`${name} must decode to exactly 32 bytes`);
  }
  return key;
}

function getKey(): Buffer {
  const key = readKey("TOKEN_ENCRYPTION_KEY");
  if (!key) {
    throw new Error("TOKEN_ENCRYPTION_KEY is not set");
  }
  return key;
}

/** Encrypts a plaintext string. Output format: [v2:]base64(iv):base64(authTag):base64(ciphertext) */
export function encryptToken(plaintext: string): string {
  const key = getKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const value = [iv.toString("base64"), authTag.toString("base64"), ciphertext.toString("base64")].join(":");
  return readKey("TOKEN_ENCRYPTION_KEY_PREVIOUS") ? VERSION_PREFIX + value : value;
}

export function decryptToken(encrypted: string): string {
  const key = getKey();
  const previous = readKey("TOKEN_ENCRYPTION_KEY_PREVIOUS");
  try {
    return decryptWith(key, encrypted);
  } catch (err) {
    // GCM authentifie la valeur : une mauvaise clé échoue toujours, elle ne rend jamais un faux jeton.
    if (!previous) throw err;
    return decryptWith(previous, encrypted);
  }
}

function decryptWith(key: Buffer, encrypted: string): string {
  const value = encrypted.startsWith(VERSION_PREFIX) ? encrypted.slice(VERSION_PREFIX.length) : encrypted;
  const [ivB64, authTagB64, ciphertextB64] = value.split(":");
  if (!ivB64 || !authTagB64 || !ciphertextB64) {
    throw new Error("Malformed encrypted token payload");
  }
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}
