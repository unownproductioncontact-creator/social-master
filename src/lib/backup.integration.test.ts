// Sauvegarde et restauration (scripts/) : aller-retour sur la base locale. La restauration vise un schéma
// Postgres à part, créé vide pour le test : les données de développement ne sont jamais touchées.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { dumpDatabase } from "../../scripts/backup-db.mjs";
import { holdOverduePublications, restoreDatabase } from "../../scripts/restore-db.mjs";
import { openBackup, sealBackup } from "../../scripts/lib/backup-file.mjs";
import { connect } from "../../scripts/lib/pg.mjs";

const EMAIL = "vitest-backup@test.local";
const SCHEMA = "vitest_restore";
const PASSPHRASE = "phrase de passe de test";
const root = path.resolve(__dirname, "../..");
let client: Awaited<ReturnType<typeof connect>>;
let userId: string;
let folder: string;
let scheduledPostId: string;

type Dump = Awaited<ReturnType<typeof dumpDatabase>>;
/**
 * Lignes triées et valeurs rangées par NOM de colonne : ni l'ordre de lecture, ni l'ordre des colonnes ne sont
 * garantis (une base qui a évolué a ses nouvelles colonnes à la fin, une base neuve suit le schéma).
 */
const content = (dump: Dump) =>
  dump.tables.map((t) => {
    const columns = [...t.columns].sort();
    return { name: t.name, columns, rows: t.rows.map((r) => JSON.stringify(columns.map((c) => r[t.columns.indexOf(c)]))).sort() };
  });

beforeAll(async () => {
  folder = mkdtempSync(path.join(tmpdir(), "sm-backup-"));
  await db.user.deleteMany({ where: { email: EMAIL } });
  const user = await db.user.create({
    data: {
      email: EMAIL,
      name: "Été « 100 % » 'quote' \\ \"x\"\nligne 2 🎴",
      passwordHash: "x",
      sessionVersion: 3,
      createdAt: new Date("2026-03-29T01:30:00.123Z"),
      socialAccounts: {
        create: { platform: "INSTAGRAM", platformAccountId: "vitest-backup", username: "u", accessTokenEnc: "a:b:c", grantedScopes: ["a,b", '"c"', ""] },
      },
      mediaAssets: { create: { storageKey: "media/x.mp4", mimeType: "video/mp4", sizeBytes: 2_000_000_000, durationSec: 0.1 + 0.2 } },
    },
    include: { socialAccounts: true, mediaAssets: true },
  });
  userId = user.id;
  await db.post.create({
    data: {
      userId,
      caption: "légende",
      hashtags: ["pokémon", "a b"],
      postMedia: { create: { mediaAssetId: user.mediaAssets[0].id } },
      postTargets: {
        create: {
          socialAccountId: user.socialAccounts[0].id,
          platform: "INSTAGRAM",
          contentType: "REEL",
          platformOptions: { n: 1.5, texte: "é\"'", liste: [null, true] },
          coverMediaAssetId: user.mediaAssets[0].id,
        },
      },
    },
  });
  const target = { socialAccountId: user.socialAccounts[0].id, platform: "INSTAGRAM", contentType: "REEL" } as const;
  const scheduled = await db.post.create({
    data: {
      userId,
      status: "SCHEDULED",
      postTargets: {
        create: [
          { ...target, scheduledAt: new Date(Date.now() - 60_000) },
          { ...target, scheduledAt: new Date(Date.now() + 60 * 60_000) },
        ],
      },
    },
  });
  scheduledPostId = scheduled.id;
  client = await connect(process.env.DATABASE_URL, "DATABASE_URL");
  await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("schema", SCHEMA);
  execFileSync("npx", ["prisma", "db", "push"], { cwd: root, env: { ...process.env, DATABASE_URL: url.toString() }, stdio: "pipe" });
}, 60_000);

afterAll(async () => {
  await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await client.end();
  await db.user.deleteMany({ where: { email: EMAIL } });
  await db.$disconnect();
  rmSync(folder, { recursive: true, force: true });
});

const run = (script: string, args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], { env: { ...process.env, ...env }, encoding: "utf8" });

describe("sauvegarde de la base", () => {
  it("aller-retour : la base restaurée est identique, ligne par ligne", async () => {
    const dump = openBackup(sealBackup(await dumpDatabase(client), PASSPHRASE), PASSPHRASE) as Dump;
    const users = dump.tables.find((t) => t.name === "users")!;
    expect(users.rows.some((row) => row.includes(userId))).toBe(true);

    const written = await restoreDatabase(client, dump, SCHEMA);
    expect(written).toBe(dump.tables.reduce((sum, t) => sum + t.rows.length, 0));
    expect(content(await dumpDatabase(client, SCHEMA))).toEqual(content(dump));
  });

  it("refuse une base qui contient déjà des données, sans rien y changer", async () => {
    const before = await dumpDatabase(client, SCHEMA);
    await expect(restoreDatabase(client, before, SCHEMA)).rejects.toThrow(/Base non vide/);
    expect(content(await dumpDatabase(client, SCHEMA))).toEqual(content(before));
  });

  it("une erreur au milieu laisse la base vide", async () => {
    const dump = await dumpDatabase(client, SCHEMA);
    await client.query(`TRUNCATE ${SCHEMA}.users CASCADE`);
    const media = dump.tables.find((t) => t.name === "post_targets")!;
    media.rows = media.rows.map((row) => row.map((value) => (value === "REEL" ? "INCONNU" : value)));
    await expect(restoreDatabase(client, dump, SCHEMA)).rejects.toThrow();
    const { rows } = await client.query(`SELECT count(*) AS n FROM ${SCHEMA}.users`);
    expect(rows[0].n).toBe("0");
  });

  it("publication dont l'heure est passée : jamais renvoyée d'office ; à venir : intacte", async () => {
    const dump = await dumpDatabase(client);
    await client.query(`TRUNCATE ${dump.tables.map((t) => `${SCHEMA}.${t.name}`).join(", ")}`);
    await restoreDatabase(client, dump, SCHEMA);
    expect(await holdOverduePublications(client, SCHEMA)).toBeGreaterThan(0);
    const { rows } = await client.query(
      `SELECT status FROM ${SCHEMA}.post_targets WHERE "postId" = $1 ORDER BY "scheduledAt"`,
      [scheduledPostId]
    );
    // PROCESSING et non PENDING : la réconciliation conclut « vérifiez avant de republier » au lieu d'envoyer.
    expect(rows.map((r) => r.status)).toEqual(["PROCESSING", "PENDING"]);
  });

  it("fichier illisible sans la phrase de passe, ou modifié", async () => {
    const sealed = sealBackup({ secret: "légende privée" }, PASSPHRASE);
    expect(sealed.includes("privée")).toBe(false);
    expect(() => openBackup(sealed, "une autre phrase de passe")).toThrow(/Phrase de passe incorrecte/);
    sealed[sealed.length - 30] ^= 1;
    expect(() => openBackup(sealed, PASSPHRASE)).toThrow(/abîmé/);
    expect(() => sealBackup({}, "court")).toThrow(/au moins 16/);
  });

  it("en ligne de commande : écrit un fichier privé, ne l'écrase pas, et refuse de restaurer sur la base en service", () => {
    const file = path.join(folder, "essai.smbackup");
    const saved = run("backup-db.mjs", [file], { BACKUP_PASSPHRASE: PASSPHRASE });
    expect(saved.stderr).toBe("");
    expect(saved.stdout).toContain("Sauvegarde écrite et relue");
    expect(saved.stdout).not.toContain("postgres:postgres");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const bytes = readFileSync(file);
    expect(run("backup-db.mjs", [file], { BACKUP_PASSPHRASE: PASSPHRASE }).status).toBe(1);
    expect(readFileSync(file).equals(bytes)).toBe(true);

    const refused = run("restore-db.mjs", [file], { BACKUP_PASSPHRASE: PASSPHRASE, RESTORE_DATABASE_URL: process.env.DATABASE_URL! });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Base non vide");
  });
});
