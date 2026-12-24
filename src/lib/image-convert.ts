import "server-only";
import sharp from "sharp";
import { getObjectBuffer, putObjectBuffer, objectExists } from "@/lib/storage";
import { convertedJpegKey } from "@/lib/media-keys";

/**
 * S'assure qu'une version JPEG de ce média existe sur R2 (Instagram n'accepte que le JPEG pour les
 * images). Convertit à la demande et met en cache sur une clé déterministe — les publications
 * suivantes du même média réutilisent le fichier déjà converti. Ne modifie jamais l'original.
 * Le JPEG n'a ni transparence (elle deviendrait noire : on met du blanc) ni, une fois converti, l'orientation
 * de la photo (on l'applique donc aux pixels).
 */
export async function ensureJpegVersion(storageKey: string, mimeType: string): Promise<string> {
  if (mimeType === "image/jpeg") return storageKey;
  // Le fichier est chargé entier en mémoire : une vidéo prise pour une photo ferait tomber le service.
  if (!mimeType.startsWith("image/")) throw new Error(`Conversion en JPEG impossible : ce média n'est pas une image (${mimeType}).`);

  const convertedKey = convertedJpegKey(storageKey);
  if (await objectExists(convertedKey)) return convertedKey;

  const original = await getObjectBuffer(storageKey);
  const jpegBuffer = await sharp(original).rotate().flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  await putObjectBuffer(convertedKey, jpegBuffer, "image/jpeg");

  return convertedKey;
}
