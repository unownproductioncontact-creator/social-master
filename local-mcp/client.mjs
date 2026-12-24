// Social Master — cœur de l'envoi DEPUIS LE MAC (CLAUDE.md §31), partagé par le serveur MCP local
// (social-master-local.mjs) et la ligne de commande (sm-upload.mjs) : jetons OAuth, connexion par le
// navigateur, dossiers autorisés et envoi direct vers R2 via une URL présignée (même circuit que la
// médiathèque web). Rien n'est écrit sur stdout (réservé au protocole MCP) : journaux sur stderr.

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { link, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Transform, pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { allowedRoots, authorizeUrl, extraRootsFrom, isInsideRoots, mediaKind, pkcePair, sizeHints } from "./lib.mjs";

const run = promisify(execFile);
export const BASE = (process.env.SOCIAL_MASTER_URL || "https://social-master-jitq.onrender.com").replace(/\/+$/, "");
const HOME_DIR = process.env.SOCIAL_MASTER_HOME || path.join(homedir(), ".social-master");
const CREDENTIALS = path.join(HOME_DIR, "credentials.json");
const LOCK = `${CREDENTIALS}.lock`;
const NO_BROWSER = process.env.SOCIAL_MASTER_NO_BROWSER === "1";
const MAX_UPLOAD_BYTES = 2_000_000_000;

// Attentes entre deux essais quand l'app ne répond pas (secondes ; les tests raccourcissent l'unité).
const RETRY_UNIT_MS = Number(process.env.SOCIAL_MASTER_RETRY_MS) || 1000;
const RETRY_STEPS = [1, 3, 8];
// Dernière étape d'un envoi : on insiste plus longtemps, le fichier entier est déjà parti.
const COMPLETE_RETRY_STEPS = [1, 3, 8, 15, 30];
const CALL_TIMEOUT_MS = 90_000;
// Au-delà, le verrou est abandonné : personne ne le garde plus longtemps qu'un appel.
const LOCK_STALE_MS = CALL_TIMEOUT_MS + 30_000;

/** Dossiers ajoutés dans ~/.social-master/config.json ({ "roots": { "Nom": "/chemin" } }) — aucun si absent. */
function readExtraRoots() {
  try {
    return extraRootsFrom(JSON.parse(readFileSync(path.join(HOME_DIR, "config.json"), "utf8")));
  } catch {
    return {};
  }
}

export const ROOTS = allowedRoots(homedir(), process.env.SOCIAL_MASTER_ROOTS, readExtraRoots());

export const log = (...args) => console.error("[social-master-local]", ...args);

// ---------------------------------------------------------------- appels à l'app

/** L'app ne répond pas (réseau coupé, redémarrage, trop de demandes) : la connexion, elle, reste valable. */
export class UnreachableError extends Error {
  constructor(detail, retryAfterMs = 0) {
    super(`Social Master est injoignable (${detail}) : réessaie dans quelques minutes.`);
    this.retryAfterMs = retryAfterMs;
  }
}

/** Il faut repasser par l'écran « Autoriser ». */
export class NeedLoginError extends Error {}

const reason = (res, body) => body.error_description || body.error || `HTTP ${res.status}`;

/** Un appel → { res, body }. Une réponse sans JSON ne vient pas de l'app (page de l'hébergeur, portail Wi-Fi). */
async function call(pathname, init) {
  let res;
  try {
    res = await fetch(`${BASE}${pathname}`, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS), ...init });
  } catch (err) {
    throw new UnreachableError(err.name === "TimeoutError" ? "pas de réponse" : err.cause?.code || "réseau");
  }
  const body = await res.json().catch(() => null);
  if (!body || res.status === 429 || res.status >= 500) {
    const detail = body?.error ? `HTTP ${res.status}, ${reason(res, body)}` : `HTTP ${res.status}`;
    throw new UnreachableError(detail, Number(res.headers.get("retry-after")) * 1000 || 0);
  }
  return { res, body };
}

/** Réessaie tant que l'app est injoignable ; toute autre erreur est définitive. */
async function withRetries(task, steps = RETRY_STEPS) {
  for (let i = 0; ; i++) {
    try {
      return await task();
    } catch (err) {
      if (!(err instanceof UnreachableError) || i >= steps.length) throw err;
      await sleep(Math.max(steps[i] * RETRY_UNIT_MS, Math.min(err.retryAfterMs, 60_000)));
    }
  }
}

// ---------------------------------------------------------------- jetons OAuth

async function loadCredentials() {
  try {
    const creds = JSON.parse(await readFile(CREDENTIALS, "utf8"));
    return creds.base === BASE ? creds : null;
  } catch {
    return null;
  }
}

/** Écriture atomique : une autre session ne lit jamais un fichier à moitié écrit. */
async function saveCredentials(creds) {
  const tmp = `${CREDENTIALS}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(creds, null, 2), { mode: 0o600, flag: "wx" });
    await rename(tmp, CREDENTIALS);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function isAlive(pid) {
  if (!pid) return true; // verrou tout juste créé, numéro pas encore écrit
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
}

/** Essaie de prendre le verrou ; écarte au passage celui d'un programme disparu. */
async function takeLock(id) {
  try {
    await writeFile(LOCK, id, { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  const [holder, info] = await Promise.all([readFile(LOCK, "utf8"), stat(LOCK)]).catch(() => []);
  if (!info) return false; // vient d'être rendu
  if (isAlive(Number(holder.split(" ")[0])) && Date.now() - info.mtimeMs < LOCK_STALE_MS) return false;
  // Écarté par renommage : une seule session y arrive. Si une autre venait de le reprendre, on lui rend.
  const aside = `${LOCK}.${randomBytes(6).toString("hex")}`;
  try {
    await rename(LOCK, aside);
  } catch {
    return false;
  }
  if ((await readFile(aside, "utf8")) !== holder) await link(aside, LOCK).catch(() => {});
  await rm(aside, { force: true });
  return false;
}

/**
 * Une seule session à la fois touche aux jetons : chaque conversation Claude a son propre serveur local,
 * toutes partagent credentials.json, et l'app refuse un jeton de renouvellement déjà utilisé.
 */
async function withLock(task) {
  await mkdir(HOME_DIR, { recursive: true, mode: 0o700 });
  const id = `${process.pid} ${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + LOCK_STALE_MS + 30_000;
  while (!(await takeLock(id))) {
    if (Date.now() > deadline) throw new Error("Une autre session renouvelle déjà la connexion à Social Master : réessaie dans un instant.");
    await sleep(50 + Math.random() * 100);
  }
  try {
    return await task();
  } finally {
    if ((await readFile(LOCK, "utf8").catch(() => "")) === id) await rm(LOCK, { force: true });
  }
}

/** Demande de jetons. `refused` sur l'erreur = l'app a vraiment rejeté le jeton ou le client. */
async function tokenRequest(params) {
  const { res, body } = await call("/api/oauth/mcp/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  if (!res.ok) {
    const refused = [400, 401].includes(res.status) && ["invalid_grant", "invalid_client"].includes(body.error);
    throw Object.assign(new Error(reason(res, body)), { refused });
  }
  if (!body.access_token || !body.refresh_token) throw new UnreachableError("réponse inattendue");
  return body;
}

async function storeTokens(clientId, tokens) {
  const creds = {
    base: BASE,
    client_id: clientId,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + tokens.expires_in * 1000,
  };
  await saveCredentials(creds);
  return creds;
}

const isUsable = (creds, refusedToken) => creds.expires_at - 60_000 > Date.now() && creds.access_token !== refusedToken;

/** Renouvellement, verrou en main. Les identifiants ne sont effacés que sur un vrai refus du jeton encore en place. */
async function renewLocked(refusedToken) {
  const creds = await loadCredentials();
  if (!creds) throw new NeedLoginError("Pas encore connecté à Social Master.");
  if (isUsable(creds, refusedToken)) return creds.access_token; // une autre session vient de le faire
  try {
    const tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: creds.refresh_token, client_id: creds.client_id });
    return (await storeTokens(creds.client_id, tokens)).access_token;
  } catch (err) {
    if (!err.refused) throw err;
    // Déjà utilisé par une session qui n'a pas attendu le verrou ? Son nouveau jeton arrive dans le fichier.
    for (let i = 0; i < 4; i++) {
      const current = await loadCredentials();
      if (current && current.refresh_token !== creds.refresh_token) return current.access_token;
      await sleep(RETRY_UNIT_MS / 2);
    }
    await rm(CREDENTIALS, { force: true });
    throw new NeedLoginError(`Connexion expirée ou révoquée (${err.message}).`);
  }
}

let renewal = null; // un seul renouvellement à la fois dans ce programme, partagé par tous les appels

/** Jeton d'accès valide (renouvelé si besoin, ou si l'app vient de refuser `refusedToken`) ; NeedLoginError si une connexion est nécessaire. */
export async function accessToken({ refusedToken } = {}) {
  const creds = await loadCredentials();
  if (!creds) throw new NeedLoginError("Pas encore connecté à Social Master.");
  if (isUsable(creds, refusedToken)) return creds.access_token;
  // Le verrou est rendu entre deux essais : une panne ne fait pas attendre les autres sessions en file.
  renewal ??= withRetries(() => withLock(() => renewLocked(refusedToken))).finally(() => {
    renewal = null;
  });
  return renewal;
}

/** Appel authentifié à l'API Social Master ; sur 401, un renouvellement forcé puis un seul nouvel essai. */
export async function api(pathname, init = {}, retrySteps = RETRY_STEPS) {
  let refusedToken;
  for (;;) {
    const token = await accessToken({ refusedToken });
    const { res, body } = await withRetries(
      () => call(pathname, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } }),
      retrySteps
    );
    if (res.status === 401) {
      if (refusedToken) throw new NeedLoginError("Accès refusé par Social Master.");
      refusedToken = token;
      continue;
    }
    if (!res.ok) throw new Error(reason(res, body));
    return body;
  }
}

// ---------------------------------------------------------------- connexion (navigateur, une fois)

let pendingLogin = null; // { urlReady, promise }

export function startLogin() {
  if (pendingLogin) return pendingLogin;
  let settleUrl;
  const urlReady = new Promise((resolve, reject) => (settleUrl = { resolve, reject }));
  const promise = (async () => {
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(16).toString("base64url");
    let settle;
    const codePromise = new Promise((resolve, reject) => (settle = { resolve, reject }));
    const http = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        ok
          ? "<p style='font-family:sans-serif'>Social Master est connecté à Claude. Tu peux fermer cet onglet.</p>"
          : "<p style='font-family:sans-serif'>Autorisation refusée ou invalide.</p>"
      );
      if (ok) settle.resolve(url.searchParams.get("code"));
      else settle.reject(new Error(url.searchParams.get("error") === "access_denied" ? "Autorisation refusée." : "Réponse d'autorisation invalide."));
    });
    await new Promise((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
    const redirectUri = `http://127.0.0.1:${http.address().port}/callback`;
    try {
      const { res, body: client } = await withRetries(() =>
        call("/api/oauth/mcp/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_name: "Envoi depuis le Mac", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
        })
      );
      if (!res.ok) throw new Error(reason(res, client));
      const url = authorizeUrl(BASE, { clientId: client.client_id, redirectUri, challenge, state });
      settleUrl.resolve(url);
      log("Autorisation :", url);
      if (!NO_BROWSER) execFile("open", [url], () => {});
      const timeout = setTimeout(() => settle.reject(new Error("Délai d'autorisation dépassé (5 min).")), 5 * 60_000);
      const code = await codePromise.finally(() => clearTimeout(timeout));
      const tokens = await withRetries(() =>
        tokenRequest({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
        })
      );
      await withLock(() => storeTokens(client.client_id, tokens));
    } finally {
      http.close();
    }
  })();
  // Sans lien (inscription refusée, app injoignable), l'attente du lien échoue elle aussi au lieu de durer toujours.
  promise.catch(settleUrl.reject);
  urlReady.catch(() => {});
  pendingLogin = { urlReady, promise };
  promise.finally(() => {
    pendingLogin = null;
  }).catch(() => {});
  return pendingLogin;
}

export async function whoAmI() {
  const me = await api("/api/mcp/me");
  return me.email;
}

// ---------------------------------------------------------------- envois

/** Chemin RÉEL (liens résolus) d'un fichier, obligatoirement dans un dossier autorisé. */
export async function resolveMediaPath(input) {
  const expanded = input.startsWith("~") ? path.join(homedir(), input.slice(1)) : input;
  let real;
  try {
    real = await realpath(path.resolve(expanded));
  } catch {
    throw new Error(`Fichier introuvable : ${input}`);
  }
  const realRoots = await Promise.all(Object.values(ROOTS).map((r) => realpath(r).catch(() => r)));
  if (!isInsideRoots(real, realRoots)) {
    throw new Error(`Accès refusé : seuls les fichiers de ${Object.keys(ROOTS).join(", ")} peuvent être envoyés.`);
  }
  return real;
}

/** Le fichier est arrivé sur le stockage mais l'app n'a pas confirmé : `mediaId` suffit pour terminer. */
export class UploadNotFinalizedError extends Error {
  constructor(mediaId, cause) {
    super(`Fichier bien envoyé, mais la dernière étape n'a pas abouti. ${cause.message} Ne le renvoie pas : termine avec le media_id ${mediaId}, dans l'heure.`, { cause });
    this.mediaId = mediaId;
  }
}

/** Dernière étape d'un envoi (sans danger si on la répète) ; sert aussi à terminer plus tard un envoi déjà arrivé. */
export async function finalizeUpload(mediaId) {
  try {
    return await api(`/api/mcp/media/${encodeURIComponent(mediaId)}/complete`, { method: "POST" }, COMPLETE_RETRY_STEPS);
  } catch (err) {
    if (err instanceof UnreachableError || err instanceof NeedLoginError) throw new UploadNotFinalizedError(mediaId, err);
    throw err;
  }
}

/** Envoi direct vers le stockage, lu au fil du disque. */
async function putFile(url, file, { mime, size, onBytes }) {
  let sent = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      sent += chunk.length;
      onBytes?.(sent);
      cb(null, chunk);
    },
  });
  // `pipeline` et non `pipe` : une erreur de lecture (fichier interdit, disque retiré) fait échouer l'envoi
  // au lieu d'arrêter tout le programme.
  let readError = null;
  const source = createReadStream(file).once("error", (err) => (readError = err));
  pipeline(source, counter, () => {});
  let put;
  try {
    put = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": mime, "Content-Length": String(size) },
      body: counter,
      duplex: "half",
    });
  } catch (err) {
    if (readError) throw new Error(`Lecture du fichier impossible (${readError.code}).`);
    throw new Error(`Envoi vers le stockage interrompu (${err.cause?.code || "réseau"}) : renvoie le fichier.`);
  } finally {
    counter.destroy(); // referme aussi le fichier si le stockage a répondu ou coupé avant la fin
  }
  if (!put.ok) throw new Error(`Envoi vers le stockage refusé (HTTP ${put.status}).`);
}

/**
 * Envoie un fichier (déjà passé par resolveMediaPath) vers la médiathèque : conversion JPEG locale par
 * l'outil macOS « sips » pour le HEIC (toujours) et le PNG/WebP (si `toJpeg`), puis presign → PUT direct
 * sur R2 → complete. `progress.onStart(nom, taille)`, `progress.onMediaId(id)` et `progress.onBytes(envoyés)`
 * suivent l'envoi.
 * Renvoie { name, media, hints } — `media` = réponse de /complete (media_id, status, kind, dimensions…).
 */
export async function uploadMedia(file, { toJpeg = false, progress = {} } = {}) {
  let tmpFile = null;
  let name = path.basename(file);
  try {
    let kind = mediaKind(file);
    if (!kind) throw new Error("Format non supporté : MP4, MOV, M4V, WebM, JPEG, PNG, WebP ou HEIC.");
    if (kind.convert || (toJpeg && (kind.mime === "image/png" || kind.mime === "image/webp"))) {
      tmpFile = path.join(tmpdir(), `social-master-${randomBytes(6).toString("hex")}.jpg`);
      await run("sips", ["-s", "format", "jpeg", file, "--out", tmpFile]);
      file = tmpFile;
      kind = { mime: "image/jpeg" };
      name = name.replace(/\.(heic|heif|png|webp)$/i, ".jpg");
    }
    const size = (await stat(file)).size;
    progress.onStart?.(name, size);
    if (size > MAX_UPLOAD_BYTES) throw new Error("Fichier trop volumineux (2 Go maximum).");

    const presign = await api("/api/mcp/media/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: name, mimeType: kind.mime, sizeBytes: size }),
    });
    progress.onMediaId?.(presign.media_id);
    await putFile(presign.upload_url, file, { mime: kind.mime, size, onBytes: progress.onBytes });
    const media = await finalizeUpload(presign.media_id);
    return { name, media, hints: sizeHints(kind.mime, size) };
  } finally {
    if (tmpFile) await rm(tmpFile, { force: true });
  }
}
