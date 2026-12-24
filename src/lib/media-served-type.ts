import { ACCEPTED_IMAGE_TYPES, ACCEPTED_VIDEO_TYPES } from "@/lib/media-validation";

const SERVED_TYPES = new Set([...ACCEPTED_IMAGE_TYPES, ...ACCEPTED_VIDEO_TYPES]);

/** Type MIME sans ses paramètres (« image/png; charset=x » → « image/png »). */
export function baseMimeType(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/** Le stockage annonce-t-il un type d'image ou de vidéo que l'app accepte ? */
export function isServableMediaType(contentType: string | null | undefined): boolean {
  return SERVED_TYPES.has(baseMimeType(contentType));
}

/**
 * En-têtes d'un fichier envoyé par un utilisateur et servi sur le domaine de l'app : seuls les types
 * image/vidéo connus gardent leur type, tout le reste devient un téléchargement inerte. `sandbox`
 * empêche l'exécution de quoi que ce soit dans tous les cas.
 */
export function servedContentHeaders(contentType: string | null | undefined): Record<string, string> {
  const servable = isServableMediaType(contentType);
  return {
    "Content-Type": servable ? baseMimeType(contentType) : "application/octet-stream",
    "Content-Disposition": servable ? "inline" : "attachment",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
  };
}
