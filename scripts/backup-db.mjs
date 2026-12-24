#!/usr/bin/env node
// Sauvegarde chiffrée de la base (toutes les tables du schéma public), en lecture seule.
//
// Usage : DATABASE_URL="…" BACKUP_PASSPHRASE="…" node scripts/backup-db.mjs [fichier.smbackup]
//
// Les fichiers médias (R2) n'y sont pas. Les jetons des réseaux y sont, déjà chiffrés par l'app : sans
// TOKEN_ENCRYPTION_KEY, gardée ailleurs, il faudra reconnecter les comptes. Voir docs/exploitation.md.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkPassphrase, openBackup, sealBackup } from "./lib/backup-file.mjs";
import { connect, databaseLabel, runAsScript } from "./lib/pg.mjs";

/**
 * Lit toutes les tables dans une seule transaction : une photo cohérente, même si l'app écrit pendant ce temps.
 * @returns {Promise<{ format: number, createdAt: string, tables: { name: string, columns: string[], rows: (string | null)[][] }[] }>}
 */
export async function dumpDatabase(client, schema = "public") {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    // row_security = off : un rôle qui ne verrait qu'une partie des lignes provoque une erreur, pas une
    // sauvegarde incomplète.
    await client.query("SET LOCAL row_security = off");
    await client.query("SET LOCAL datestyle = 'ISO'");
    await client.query("SET LOCAL timezone = 'UTC'");
    const names = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename", [schema]);
    const tables = [];
    for (const { tablename } of names.rows) {
      const from = `${client.escapeIdentifier(schema)}.${client.escapeIdentifier(tablename)}`;
      const result = await client.query({ text: `SELECT * FROM ${from}`, rowMode: "array" });
      tables.push({ name: tablename, columns: result.fields.map((field) => field.name), rows: result.rows });
    }
    if (tables.length === 0) throw new Error("Aucune table trouvée : ce n'est pas la base de Social Master.");
    return { format: 1, createdAt: new Date().toISOString(), tables };
  } finally {
    await client.query("ROLLBACK"); // rien n'a été écrit
  }
}

await runAsScript(import.meta.url, async () => {
  const passphrase = process.env.BACKUP_PASSPHRASE;
  checkPassphrase(passphrase);
  const stamp = new Date().toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  const target = path.resolve(process.argv[2] ?? `social-master-${stamp}.smbackup`);

  const client = await connect(process.env.DATABASE_URL, "DATABASE_URL");
  let dump;
  try {
    dump = await dumpDatabase(client);
  } finally {
    await client.end();
  }
  // wx : n'écrase jamais une sauvegarde existante. 600 : lisible par ce seul utilisateur.
  writeFileSync(target, sealBackup(dump, passphrase), { flag: "wx", mode: 0o600 });

  // Relu depuis le disque : une sauvegarde qu'on ne sait pas rouvrir n'en est pas une.
  const saved = openBackup(readFileSync(target), passphrase);
  console.log(`Base ${databaseLabel(process.env.DATABASE_URL)}`);
  for (const table of saved.tables) console.log(`  ${table.name} : ${table.rows.length}`);
  console.log(`Sauvegarde écrite et relue : ${target}`);
});
