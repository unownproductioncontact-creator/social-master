// Format d'un fichier de sauvegarde : JSON compressé (gzip) puis chiffré (AES-256-GCM), la clé étant dérivée
// de la phrase de passe par scrypt. En-tête en clair : marque, sel, vecteur ; il est authentifié avec le reste.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

const MAGIC = Buffer.from("SMBACKUP1\n");
const SALT = 16;
const IV = 12;
const TAG = 16;
const MIN_PASSPHRASE = 16;

export function checkPassphrase(passphrase) {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`BACKUP_PASSPHRASE doit contenir au moins ${MIN_PASSPHRASE} caractères.`);
  }
}

function deriveKey(passphrase, salt) {
  checkPassphrase(passphrase);
  // N = 2^17 : environ une demi-seconde et 128 Mo par essai, ce qui rend la devinette très coûteuse.
  return scryptSync(passphrase, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
}

export function sealBackup(dump, passphrase) {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(dump))), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

export function openBackup(file, passphrase) {
  const headerLength = MAGIC.length + SALT + IV;
  if (file.length < headerLength + TAG || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Ce fichier n'est pas une sauvegarde Social Master.");
  }
  const header = file.subarray(0, headerLength);
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT);
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), header.subarray(MAGIC.length + SALT));
  decipher.setAAD(header);
  decipher.setAuthTag(file.subarray(file.length - TAG));
  let compressed;
  try {
    compressed = Buffer.concat([decipher.update(file.subarray(headerLength, file.length - TAG)), decipher.final()]);
  } catch {
    throw new Error("Phrase de passe incorrecte, ou fichier abîmé.");
  }
  return JSON.parse(gunzipSync(compressed).toString("utf8"));
}
