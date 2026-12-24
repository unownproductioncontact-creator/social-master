import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { localTime } from "./lib.mjs";

// Outils d'envoi depuis le Mac (CLAUDE.md §31), lancés comme en vrai : de VRAIS programmes Node, un
// dossier de connexion temporaire et un faux Social Master local. Jamais la production ni ~/.social-master.

const CLIENT = path.join(__dirname, "client.mjs");
const SM_UPLOAD = path.join(__dirname, "sm-upload.mjs");
const SM_YOUTUBE_ID = path.join(__dirname, "sm-youtube-id.mjs");
const MCP_SERVER = path.join(__dirname, "social-master-local.mjs");

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => boolean | void;

let dir: string; // dossier temporaire du test
let home: string; // remplace ~/.social-master
let media: string; // seul dossier autorisé
let server: Server;
let base: string;
// Faux Social Master : jetons acceptés en ce moment, et journal des appels reçus.
let refreshToken: string;
let validAccess: Set<string>;
let calls: string[];
let refreshes: Array<"ok" | "invalid_grant">;
let received: Map<string, number>;
/** Réponse imposée par un test ; renvoie true si elle a répondu. */
let intercept: Handler;

const credentialsFile = () => path.join(home, "credentials.json");
const readCredentials = () => JSON.parse(readFileSync(credentialsFile(), "utf8"));

function connect(overrides: Record<string, unknown> = {}) {
  const creds = { base, client_id: "client-1", access_token: "access-0", refresh_token: "refresh-0", expires_at: 0, ...overrides };
  writeFileSync(credentialsFile(), JSON.stringify(creds), { mode: 0o600 });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function handle(req: IncomingMessage, body: string, res: ServerResponse) {
  const url = req.url ?? "";
  calls.push(`${req.method} ${url}`);
  if (intercept(req, body, res)) return;
  if (url === "/api/oauth/mcp/token") {
    // Comme la production : l'ancien jeton de renouvellement est refusé immédiatement.
    if (new URLSearchParams(body).get("refresh_token") !== refreshToken) {
      refreshes.push("invalid_grant");
      return json(res, 400, { error: "invalid_grant", error_description: "Jeton de rafraîchissement déjà utilisé." });
    }
    refreshes.push("ok");
    const n = refreshes.length;
    refreshToken = `refresh-${n}`;
    validAccess = new Set([`access-${n}`]);
    // Réponse un peu lente : laisse aux autres sessions le temps de se croiser.
    return void setTimeout(() => json(res, 200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600 }), 60);
  }
  if (url.startsWith("/put/")) {
    received.set(url.slice(5), Buffer.byteLength(body, "latin1"));
    return void res.writeHead(200).end();
  }
  if (!validAccess.has((req.headers.authorization ?? "").replace("Bearer ", ""))) return json(res, 401, { error: "invalid_token" });
  if (url === "/api/mcp/me") return json(res, 200, { email: "test@test.local" });
  if (url === "/api/mcp/media/presign") return json(res, 200, { media_id: "media-1", upload_url: `${base}/put/media-1` });
  if (url === "/api/mcp/media/media-1/complete") {
    return json(res, 200, { media_id: "media-1", status: "ready", kind: "image", size_mb: 0.1, width: 4, height: 5 });
  }
  json(res, 404, { error: "Média introuvable." });
}

function env(extra: Record<string, string> = {}) {
  return {
    NODE_ENV: "test" as const,
    PATH: process.env.PATH ?? "",
    HOME: dir,
    SOCIAL_MASTER_URL: base,
    SOCIAL_MASTER_HOME: home,
    SOCIAL_MASTER_ROOTS: `Test=${media}`,
    SOCIAL_MASTER_NO_BROWSER: "1",
    SOCIAL_MASTER_RETRY_MS: "10",
    ...extra,
  };
}

function runNode(args: string[], extraEnv?: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: env(extraEnv) });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** Exécute `code` dans un programme à part, avec le client importé ; renvoie ce qu'il a donné. */
async function inClient(code: string): Promise<{ value?: unknown; error?: string; type?: string }> {
  const script = `import * as client from ${JSON.stringify(CLIENT)};
const run = async () => { ${code} };
console.log(JSON.stringify(await run().then((value) => ({ value }), (e) => ({ error: e.message, type: e.constructor.name }))));`;
  const { out, err } = await runNode(["--input-type=module", "-e", script]);
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`sortie inattendue : ${out}\n${err}`);
  }
}

/** Numéro d'un programme qui vient de se terminer. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => child.on("close", r));
  return child.pid!;
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "sm-local-mcp-"));
  home = path.join(dir, "connexion");
  media = path.join(dir, "medias");
  mkdirSync(home);
  mkdirSync(media);
  refreshToken = "refresh-0";
  validAccess = new Set(["access-0"]);
  calls = [];
  refreshes = [];
  received = new Map();
  intercept = () => false;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => handle(req, Buffer.concat(chunks).toString("latin1"), res));
    req.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const refuseWith = (part: string, status: number, body = "Bad Gateway") => {
  intercept = (req, _body, res) => {
    if (!req.url?.includes(part)) return false;
    res.writeHead(status).end(body);
    return true;
  };
};

describe("connexion partagée entre plusieurs sessions", () => {
  it.each([false, true])("8 programmes, 3 appels chacun, jeton expiré (verrou abandonné : %s) : un seul renouvellement, personne n'est déconnecté", async (abandoned) => {
    connect();
    if (abandoned) writeFileSync(`${credentialsFile()}.lock`, `${await deadPid()} abandonne`);
    const code = `return Promise.all([client.accessToken(), client.whoAmI(), client.accessToken()]);`;
    const results = await Promise.all(Array.from({ length: 8 }, () => inClient(code)));

    for (const r of results) expect(r).toEqual({ value: ["access-1", "test@test.local", "access-1"] });
    expect(refreshes).toEqual(["ok"]);
    expect(readCredentials()).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1", client_id: "client-1" });
    expect(statSync(credentialsFile()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["credentials.json"]); // ni verrou ni fichier temporaire oublié
  });

  it("plusieurs sessions dont le jeton est refusé (401) avant l'heure : un seul renouvellement forcé", async () => {
    connect({ expires_at: Date.now() + 3_600_000 });
    validAccess = new Set();
    const results = await Promise.all(Array.from({ length: 5 }, () => inClient("return client.whoAmI();")));
    for (const r of results) expect(r).toEqual({ value: "test@test.local" });
    expect(refreshes).toEqual(["ok"]);
  });

  it("un 401 qui persiste : un seul nouvel essai, puis connexion demandée sans rien effacer", async () => {
    connect({ expires_at: Date.now() + 3_600_000 });
    refuseWith("/api/mcp/me", 401, '{"error":"invalid_token"}');
    expect(await inClient("return client.whoAmI();")).toMatchObject({ type: "NeedLoginError" });
    expect(calls.filter((c) => c === "GET /api/mcp/me")).toHaveLength(2);
    expect(refreshes).toEqual(["ok"]);
    expect(existsSync(credentialsFile())).toBe(true);
  });

  it("jeton déjà utilisé par une session qui ignore le verrou : on prend le nouveau au lieu d'effacer", async () => {
    connect();
    intercept = (req, _body, res) => {
      if (!req.url?.includes("/token")) return false;
      connect({ access_token: "access-9", refresh_token: "refresh-9", expires_at: Date.now() + 3_600_000 });
      json(res, 400, { error: "invalid_grant" });
      return true;
    };
    expect(await inClient("return client.accessToken();")).toEqual({ value: "access-9" });
    expect(readCredentials().refresh_token).toBe("refresh-9");
  });

  it("vrai refus du jeton encore en place : identifiants effacés, connexion demandée", async () => {
    connect({ refresh_token: "revoque" });
    expect(await inClient("return client.accessToken();")).toMatchObject({ type: "NeedLoginError" });
    expect(existsSync(credentialsFile())).toBe(false);
  });

  it("verrou d'un programme disparu, ou beaucoup trop ancien : repris", async () => {
    const lock = `${credentialsFile()}.lock`;
    connect();
    writeFileSync(lock, `${await deadPid()} abandonne`);
    expect(await inClient("return client.accessToken();")).toEqual({ value: "access-1" });

    connect({ refresh_token: refreshToken });
    writeFileSync(lock, `${process.pid} bloque`);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    expect(await inClient("return client.accessToken();")).toEqual({ value: "access-2" });
    expect(readdirSync(home)).toEqual(["credentials.json"]);
  });

  it("verrou tenu par une autre session : on attend qu'elle le rende", async () => {
    connect();
    const lock = `${credentialsFile()}.lock`;
    writeFileSync(lock, `${process.pid} en-cours`);
    const pending = inClient("return client.accessToken();");
    await new Promise((r) => setTimeout(r, 600));
    expect(calls).toEqual([]);
    connect({ access_token: "access-7", refresh_token: "refresh-7", expires_at: Date.now() + 3_600_000 });
    rmSync(lock);
    expect(await pending).toEqual({ value: "access-7" });
    expect(calls).toEqual([]); // l'autre avait déjà renouvelé : rien à demander
  });
});

describe("Social Master injoignable", () => {
  it("503 passager : réessayé, sans que l'appelant le voie", async () => {
    connect();
    let failures = 0;
    intercept = (req, _body, res) => {
      if (!req.url?.includes("/token") || failures >= 2) return false;
      failures++;
      res.writeHead(503).end("Service Unavailable");
      return true;
    };
    expect(await inClient("return client.whoAmI();")).toEqual({ value: "test@test.local" });
    expect(failures).toBe(2);
  });

  it.each([
    ["503 qui dure", 503, "Service Unavailable"],
    ["trop de demandes", 429, '{"error":"too_many_requests"}'],
    ["page web à la place de l'app", 200, "<html>Connexion au Wi-Fi</html>"],
    ["réponse sans jeton", 200, "{}"],
  ])("%s : « injoignable », connexion gardée", async (_name, status, body) => {
    connect();
    refuseWith("/token", status, body);
    const result = await inClient("return client.accessToken();");
    expect(result).toMatchObject({ type: "UnreachableError", error: expect.stringContaining("Social Master est injoignable") });
    expect(readCredentials().refresh_token).toBe("refresh-0");
  });

  it("réseau coupé : « injoignable », connexion gardée ; elle remarche au retour du réseau", async () => {
    const real = base;
    base = "http://127.0.0.1:9"; // port fermé
    connect();
    expect(await inClient("return client.accessToken();")).toMatchObject({ type: "UnreachableError" });
    expect(readCredentials().refresh_token).toBe("refresh-0");
    base = real;
    connect();
    expect(await inClient("return client.accessToken();")).toEqual({ value: "access-1" });
  });
});

describe("sm-upload", () => {
  beforeEach(() => {
    connect({ expires_at: Date.now() + 3_600_000 });
    writeFileSync(path.join(media, "slide.jpg"), Buffer.alloc(200_000, 1));
  });

  it("envoi normal : même sortie qu'avant", async () => {
    const r = await runNode([SM_UPLOAD, path.join(media, "slide.jpg")]);
    expect(r).toMatchObject({ code: 0, out: "media-1\tslide.jpg\timage\t4x5\nmedia_ids: media-1\n" });
    expect(received.get("media-1")).toBe(200_000);
  });

  it("dernière étape en panne un instant : réessayée, le fichier ne part qu'une fois", async () => {
    let failed = false;
    intercept = (req, _body, res) => {
      if (failed || !req.url?.endsWith("/complete")) return false;
      failed = true;
      res.writeHead(502).end("Bad Gateway");
      return true;
    };
    expect(await runNode([SM_UPLOAD, path.join(media, "slide.jpg")])).toMatchObject({ code: 0 });
    expect(calls.filter((c) => c.startsWith("PUT"))).toHaveLength(1);
  });

  it("dernière étape en panne durable : media_id et marche à suivre, puis --finish termine sans renvoyer", async () => {
    refuseWith("/complete", 502);
    const r = await runNode([SM_UPLOAD, path.join(media, "slide.jpg")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("sm-upload.mjs --finish media-1");

    intercept = () => false;
    calls = [];
    expect(await runNode([SM_UPLOAD, "--finish", "media-1"])).toMatchObject({ code: 0, out: "media-1\t-\timage\t4x5\n" });
    expect(calls).toEqual(["GET /api/mcp/me", "POST /api/mcp/media/media-1/complete"]);
  });

  it.skipIf(process.getuid?.() === 0)("fichier illisible : échec expliqué, le programme ne s'arrête pas en plein vol", async () => {
    chmodSync(path.join(media, "slide.jpg"), 0o000);
    const r = await runNode([SM_UPLOAD, path.join(media, "slide.jpg")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Lecture du fichier impossible (EACCES)");
  });

  it("inscription impossible pendant --login : code 1 et raison, pas un faux succès", async () => {
    rmSync(credentialsFile());
    refuseWith("/register", 429, '{"error":"too_many_requests"}');
    const r = await runNode([SM_UPLOAD, "--login"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Social Master est injoignable");
    expect(r.err + r.out).not.toContain("refresh-");
  });
});

describe("sm-youtube-id", () => {
  it("jeton refusé en cours de route : renouvelé, l'identifiant sort quand même", async () => {
    connect({ expires_at: Date.now() + 3_600_000 });
    validAccess = new Set();
    const post = { targets: [{ platform: "YOUTUBE", status: "PLATFORM_SCHEDULED", url: "https://www.youtube.com/shorts/abc123", youtube_live: { upload_status: "processed" } }] };
    intercept = (req, _body, res) => {
      if (req.url !== "/api/mcp" || !validAccess.has((req.headers.authorization ?? "").replace("Bearer ", ""))) return false;
      json(res, 200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(post) }] } });
      return true;
    };
    expect(await runNode([SM_YOUTUBE_ID, "post-1"])).toMatchObject({ code: 0, out: "abc123\n" });
  });
});

describe("sm-youtube-id sur un post présent sur deux chaînes", () => {
  const target = (id: string, status: string, published_at: string | null) => ({
    platform: "YOUTUBE", status, published_at, url: `https://www.youtube.com/shorts/${id}`, youtube_live: { upload_status: "processed" },
  });
  it.each([
    ["la vidéo programmée, pas celle déjà publiée", [target("ancienne", "PUBLISHED", "2026-12-01 18:00"), target("nouvelle", "PLATFORM_SCHEDULED", null)]],
    ["la dernière publiée", [target("ancienne", "PUBLISHED", "2026-12-01 18:00"), target("nouvelle", "PUBLISHED", "2026-12-03 18:00")]],
  ])("renvoie %s", async (_name, targets) => {
    connect({ expires_at: Date.now() + 3_600_000 });
    intercept = (req, _body, res) => {
      if (req.url !== "/api/mcp") return false;
      json(res, 200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ targets }) }] } });
      return true;
    };
    expect(await runNode([SM_YOUTUBE_ID, "post-1"])).toMatchObject({ code: 0, out: "nouvelle\n" });
  });
});

describe("serveur MCP local", () => {
  async function withServer<T>(task: (call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<T>): Promise<T> {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_SERVER], env: env({ TZ: "Europe/Paris" }), stderr: "ignore" }));
    try {
      return await task(async (name, args = {}) => {
        const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
        return result.content[0].text;
      });
    } finally {
      await client.close();
    }
  }

  it("dates des fichiers à l'heure du Mac, y compris autour de minuit", async () => {
    const file = path.join(media, "export.mp4");
    writeFileSync(file, "x");
    const date = new Date("2026-12-22T23:30:00Z");
    utimesSync(file, date, date);
    const [listed] = JSON.parse(await withServer((call) => call("list_local_media")));
    expect(listed.modified).toBe("2026-12-23 00:30 (heure du Mac)");
    expect(localTime(new Date("2026-07-01T12:00:00Z"), "Europe/Paris")).toBe("2026-07-01 14:00 (heure du Mac)");
  });

  it("connexion impossible : réponse d'erreur, l'appel ne reste pas bloqué", async () => {
    refuseWith("/register", 503);
    expect(await withServer((call) => call("connect_social_master"))).toContain("Social Master est injoignable");
  });

  it("envoi arrivé mais pas confirmé : media_id rendu, puis terminé sans renvoyer le fichier", async () => {
    connect({ expires_at: Date.now() + 3_600_000 });
    const file = path.join(media, "slide.jpg");
    writeFileSync(file, Buffer.alloc(1000, 1));
    refuseWith("/complete", 502);
    await withServer(async (call) => {
      const failed = JSON.parse(await call("upload_local_media", { path: file }));
      expect(failed).toMatchObject({ status: "failed", media_id: "media-1", next: expect.stringContaining("sans renvoyer") });

      intercept = () => false;
      const done = JSON.parse(await call("upload_local_media", { path: file, media_id: "media-1" }));
      expect(done).toMatchObject({ status: "ready", media_id: "media-1" });
      expect(calls.filter((c) => c.startsWith("PUT"))).toHaveLength(1);
    });
  });
});
