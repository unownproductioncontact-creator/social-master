#!/usr/bin/env node
// Remet une sauvegarde de scripts/backup-db.mjs dans une base VIDE dont les tables existent déjà.
//
// Usage : DATABASE_URL="…nouvelle base…" npx prisma db push
//         RESTORE_DATABASE_URL="…nouvelle base…" BACKUP_PASSPHRASE="…" node scripts/restore-db.mjs fichier.smbackup
//
// RESTORE_DATABASE_URL et non DATABASE_URL : on ne vise jamais la base habituelle par inadvertance.
import { readFileSync } from "node:fs";
import { openBackup } from "./lib/backup-file.mjs";
import { connect, databaseLabel, runAsScript } from "./lib/pg.mjs";

/** Tables rangées pour qu'une ligne soit toujours écrite après celles auxquelles elle se rattache. */
export async function insertionOrder(client, schema) {
  const { rows } = await client.query(
    `SELECT t.relname AS "table", p.relname AS parent
       FROM pg_class t
       JOIN pg_namespace n ON n.oid = t.relnamespace
       LEFT JOIN pg_constraint c ON c.conrelid = t.oid AND c.contype = 'f' AND c.confrelid <> t.oid
       LEFT JOIN pg_class p ON p.oid = c.confrelid
      WHERE n.nspname = $1 AND t.relkind = 'r'
      ORDER BY t.relname`,
    [schema]
  );
  const parents = new Map();
  for (const row of rows) {
    if (!parents.has(row.table)) parents.set(row.table, new Set());
    if (row.parent) parents.get(row.table).add(row.parent);
  }
  const order = [];
  while (order.length < parents.size) {
    const ready = [...parents.keys()].filter((t) => !order.includes(t) && [...parents.get(t)].every((p) => order.includes(p)));
    if (ready.length === 0) throw new Error("Tables liées en boucle : ordre d'écriture impossible à trouver.");
    order.push(...ready);
  }
  return order;
}

/** Tout ou rien : une erreur en cours de route laisse la base vide. Renvoie le nombre de lignes écrites. */
export async function restoreDatabase(client, dump, schema = "public") {
  if (dump.format !== 1) throw new Error("Format de sauvegarde inconnu : utilisez la version de l'app qui l'a écrite.");
  const qualified = (table) => `${client.escapeIdentifier(schema)}.${client.escapeIdentifier(table)}`;

  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL timezone = 'UTC'");
    const order = await insertionOrder(client, schema);
    const missing = dump.tables.filter((t) => !order.includes(t.name)).map((t) => t.name);
    if (missing.length > 0) {
      throw new Error(`Tables absentes (${missing.join(", ")}) : lancez d'abord « npx prisma db push » sur cette base.`);
    }
    for (const table of order) {
      // Verrou : personne n'écrit entre ce contrôle et la fin de la restauration.
      await client.query(`LOCK TABLE ${qualified(table)} IN EXCLUSIVE MODE`);
      const { rows } = await client.query(`SELECT 1 FROM ${qualified(table)} LIMIT 1`);
      if (rows.length > 0) throw new Error(`Base non vide (table ${table}) : restauration refusée, rien n'a été modifié.`);
    }

    let written = 0;
    for (const name of order) {
      const table = dump.tables.find((t) => t.name === name);
      if (!table) continue; // table ajoutée à l'app depuis la sauvegarde
      const columns = table.columns.map((c) => client.escapeIdentifier(c)).join(", ");
      // Postgres accepte 65 535 valeurs par requête.
      const batch = Math.max(1, Math.min(500, Math.floor(60_000 / table.columns.length)));
      for (let i = 0; i < table.rows.length; i += batch) {
        const rows = table.rows.slice(i, i + batch);
        let n = 0;
        const values = rows.map((row) => `(${row.map(() => `$${++n}`).join(", ")})`).join(", ");
        const result = await client.query(`INSERT INTO ${qualified(name)} (${columns}) VALUES ${values}`, rows.flat());
        written += result.rowCount;
      }
    }
    await client.query("COMMIT");
    return written;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/**
 * Publications dont l'heure est passée depuis la sauvegarde : peut-être déjà en ligne, l'app les renverrait
 * pourtant à son premier passage. Marquées « en cours », elles sont conclues par la réconciliation en échec
 * « vérifiez avant de republier », sans rien envoyer. Renvoie leur nombre.
 */
export async function holdOverduePublications(client, schema = "public") {
  const of = client.escapeIdentifier(schema);
  const result = await client.query(
    `UPDATE ${of}.post_targets t SET status = 'PROCESSING'
       FROM ${of}.posts p
      WHERE p.id = t."postId" AND p.status = 'SCHEDULED' AND t.status = 'PENDING'
        AND t."scheduledAt" <= now() AT TIME ZONE 'UTC'`
  );
  return result.rowCount;
}

await runAsScript(import.meta.url, async () => {
  if (!process.argv[2]) throw new Error("Indiquez le fichier de sauvegarde.");
  const dump = openBackup(readFileSync(process.argv[2]), process.env.BACKUP_PASSPHRASE);

  const client = await connect(process.env.RESTORE_DATABASE_URL, "RESTORE_DATABASE_URL");
  try {
    const written = await restoreDatabase(client, dump);
    console.log(`${written} lignes remises dans ${databaseLabel(process.env.RESTORE_DATABASE_URL)} (sauvegarde du ${dump.createdAt}).`);
    const held = await holdOverduePublications(client);
    if (held > 0) console.log(`${held} publications dont l'heure est passée : à vérifier sur chaque réseau, l'app ne les renverra pas.`);
  } finally {
    await client.end();
  }
});
