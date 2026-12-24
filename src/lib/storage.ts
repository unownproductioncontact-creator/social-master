import "server-only";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  NotFound,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Upload } from "@aws-sdk/lib-storage";
import type { Readable } from "node:stream";
import { appUrl } from "@/lib/app-url";
import { signedWorkerMediaUrl } from "@/lib/media-url";

function getClient(): S3Client {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("Variables R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY manquantes");
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    // Les versions récentes du SDK v3 calculent par défaut un checksum (x-amz-checksum-crc32,
    // requestChecksumCalculation: "WHEN_SUPPORTED") que Cloudflare R2 ne gère pas correctement
    // sur les URLs présignées — la requête PUT échoue silencieusement côté navigateur
    // (fetch()/XHR lèvent une erreur réseau, sans code HTTP exploitable). Constaté en prod le
    // 08/07/2026. Correctif standard R2 : revenir à l'ancien comportement (checksum uniquement
    // si explicitement requis par l'opération).
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
}

function getBucket(): string {
  const bucket = process.env.R2_BUCKET;
  if (!bucket) throw new Error("R2_BUCKET manquant");
  return bucket;
}

/** URL présignée pour un upload direct navigateur → R2 (PUT), valide 10 minutes. */
export async function createPresignedUploadUrl(key: string, contentType: string): Promise<string> {
  const client = getClient();
  const command = new PutObjectCommand({ Bucket: getBucket(), Key: key, ContentType: contentType });
  return getSignedUrl(client, command, { expiresIn: 600 });
}

/** Stream brut d'un objet R2, pour la route proxy /api/m/[...key] (jamais bufferisé en RAM). */
export async function getObjectStream(key: string, range?: string) {
  const client = getClient();
  const command = new GetObjectCommand({ Bucket: getBucket(), Key: key, Range: range });
  return client.send(command);
}

export async function deleteObject(key: string): Promise<void> {
  const client = getClient();
  await client.send(new DeleteObjectCommand({ Bucket: getBucket(), Key: key }));
}

/** Bufferise un objet entier en RAM — réservé aux petits fichiers (images). Ne jamais utiliser pour des vidéos. */
export async function getObjectBuffer(key: string): Promise<Buffer> {
  const object = await getObjectStream(key);
  if (!object.Body) throw new Error(`Objet R2 introuvable : ${key}`);
  const bytes = await object.Body.transformToByteArray();
  return Buffer.from(bytes);
}

/**
 * Envoie un flux de taille inconnue vers R2 en multipart (lib-storage) : mémoire bornée à
 * partSize × queueSize (16 Mo), jamais le fichier entier en RAM (règle d'ingénierie n°7).
 */
export async function uploadStream(key: string, body: Readable, contentType: string): Promise<void> {
  const upload = new Upload({
    client: getClient(),
    params: { Bucket: getBucket(), Key: key, Body: body, ContentType: contentType },
    partSize: 8 * 1024 * 1024,
    queueSize: 2,
  });
  await upload.done();
}

/** Lit les octets [start, endInclusive] d'un objet R2 (lecture partielle des en-têtes MP4). */
export async function readObjectRange(key: string, start: number, endInclusive: number): Promise<Uint8Array> {
  const object = await getObjectStream(key, `bytes=${start}-${endInclusive}`);
  if (!object.Body) throw new Error(`Objet R2 introuvable : ${key}`);
  return object.Body.transformToByteArray();
}

export async function putObjectBuffer(key: string, body: Buffer, contentType: string): Promise<void> {
  const client = getClient();
  await client.send(new PutObjectCommand({ Bucket: getBucket(), Key: key, Body: body, ContentType: contentType }));
}

export async function objectExists(key: string): Promise<boolean> {
  const client = getClient();
  try {
    await client.send(new GetObjectCommand({ Bucket: getBucket(), Key: key, Range: "bytes=0-0" }));
    return true;
  } catch {
    return false;
  }
}

export type HeadObjectResult =
  | { outcome: "found"; sizeBytes: number; contentType: string | null }
  | { outcome: "not_found" }
  /** Échec réseau/R2 indéterminé (ni confirmation ni infirmation de présence) — voir l'appelant dans complete/route.ts : tolérant, ne doit pas bloquer l'utilisateur pour un aléa R2. */
  | { outcome: "error"; error: unknown };

/**
 * HeadObject R2 : confirme l'existence réelle d'un objet et sa taille exacte, sans télécharger
 * son contenu (contrairement à `objectExists()` ci-dessus, qui ne renvoie qu'un booléen — utilisé
 * ailleurs par `image-convert.ts`, laissé intact). Distingue explicitement "objet absent"
 * (`not_found`, cas métier normal) d'une erreur réseau/service indéterminée (`error`, cas
 * transitoire à ne pas traiter comme une absence).
 */
export async function headObject(key: string): Promise<HeadObjectResult> {
  const client = getClient();
  try {
    const result = await client.send(new HeadObjectCommand({ Bucket: getBucket(), Key: key }));
    return { outcome: "found", sizeBytes: result.ContentLength ?? 0, contentType: result.ContentType ?? null };
  } catch (error) {
    if (error instanceof NotFound) {
      return { outcome: "not_found" };
    }
    // Le SDK v3 ne renvoie pas toujours une NotFound typée pour un HEAD 404 (selon l'implémentation
    // S3-compatible) — on retombe sur le nom/code HTTP en repli.
    const name = error instanceof Error ? error.name : undefined;
    const httpStatus =
      typeof error === "object" && error !== null && "$metadata" in error
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        : undefined;
    if (name === "NotFound" || httpStatus === 404) {
      return { outcome: "not_found" };
    }
    return { outcome: "error", error };
  }
}

export function buildStorageKey(userId: string, fileName: string): string {
  const safeName = fileName.replace(/[^a-zA-Z0-9.\-_]/g, "_");
  const uniquePrefix = crypto.randomUUID();
  return `media/${userId}/${uniquePrefix}-${safeName}`;
}

/**
 * URL publique d'un média. Avec `MEDIA_WORKER_URL` + `MEDIA_SIGNING_SECRET` : lien signé vers le
 * Worker Cloudflare (CLAUDE.md §36), le fichier ne passe plus par Render (sortie facturée au-delà
 * de 5 Go/mois). Sans : notre proxy `/api/m/` (comportement historique, retour arrière possible).
 */
export function getPublicMediaUrl(key: string): string {
  const workerUrl = process.env.MEDIA_WORKER_URL;
  const secret = process.env.MEDIA_SIGNING_SECRET;
  if (workerUrl && secret) return signedWorkerMediaUrl(workerUrl, secret, key);
  return `${appUrl()}/api/m/${key}`;
}

/**
 * Envois poussés par le Worker Cloudflare (`POST /push`, CLAUDE.md §36) : null si non configuré, et
 * l'appelant garde alors son envoi direct depuis Render.
 */
export function mediaWorkerPushConfig(): { url: string; secret: string } | null {
  const url = process.env.MEDIA_WORKER_URL;
  const secret = process.env.MEDIA_PUSH_SECRET;
  return url && secret ? { url: url.replace(/\/+$/, ""), secret } : null;
}

/** Vrai quand les médias sont servis par le Worker Cloudflare. */
export function mediaWorkerEnabled(): boolean {
  return Boolean(process.env.MEDIA_WORKER_URL && process.env.MEDIA_SIGNING_SECRET);
}
