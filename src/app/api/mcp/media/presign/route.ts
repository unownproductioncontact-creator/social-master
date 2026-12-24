import { startUploadForUser } from "@/lib/media-upload";
import { authenticateBearer, unauthorized } from "@/lib/mcp/bearer";
import { jsonResponse, preflight } from "@/lib/mcp/http";

/** Envoi depuis le Mac (CLAUDE.md §31), étape 1 : réserve le média et renvoie une URL présignée R2. */
export async function POST(req: Request) {
  const auth = await authenticateBearer(req);
  if (!auth) return unauthorized();
  const result = await startUploadForUser(auth.userId, await req.json().catch(() => null));
  if (!result.ok) {
    // L'outil du Mac attend ce délai avant de réessayer (gros carrousel : plus de 30 envois par minute).
    const headers = result.retryAfterSec ? { "Retry-After": String(result.retryAfterSec) } : undefined;
    return jsonResponse({ error: result.error }, result.status, headers);
  }
  return jsonResponse({ media_id: result.mediaAssetId, upload_url: result.uploadUrl });
}

export function OPTIONS() {
  return preflight();
}
