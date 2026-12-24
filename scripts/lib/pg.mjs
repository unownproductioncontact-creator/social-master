// Connexion commune aux scripts lancés à la main : mêmes règles TLS que l'app (src/lib/db-ssl.ts).
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";

/** Tout reste en texte, tel que Postgres l'écrit : aucune perte de précision (dates, nombres, JSON, tableaux). */
const asText = { getTypeParser: () => (value) => value };

export async function connect(rawUrl, variable) {
  if (!rawUrl) throw new Error(`${variable} est vide : donnez l'adresse de la base.`);
  const url = new URL(rawUrl);
  for (const param of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslnegotiation", "uselibpqcompat"]) {
    url.searchParams.delete(param);
  }
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const ca = process.env.DATABASE_CA_CERT?.replaceAll("\\n", "\n").trim();
  const client = new pg.Client({
    connectionString: url.toString(),
    ssl: isLocal ? undefined : ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: false },
    types: asText,
  });
  await client.connect();
  return client;
}

/** Nom de la base pour l'affichage, sans identifiant ni mot de passe. */
export const databaseLabel = (rawUrl) => {
  const url = new URL(rawUrl);
  return `${url.host}${url.pathname}`;
};

/** Lance `main` seulement si le fichier est exécuté directement (pas importé par un test). */
export async function runAsScript(metaUrl, main) {
  if (!process.argv[1] || metaUrl !== pathToFileURL(realpathSync(process.argv[1])).href) return;
  try {
    await main();
  } catch (err) {
    console.error(`Échec : ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  }
}
