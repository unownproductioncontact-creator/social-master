import { getObjectStream, mediaWorkerEnabled } from "@/lib/storage";
import { servedContentHeaders } from "@/lib/media-served-type";

/**
 * Ancien proxy public des médias, gardé seulement comme retour arrière : fermé (404) dès que le Worker
 * Cloudflare sert les médias par liens signés (CLAUDE.md §36).
 */
export async function GET(req: Request, ctx: RouteContext<"/api/m/[...key]">) {
  if (mediaWorkerEnabled()) return new Response("Not found", { status: 404 });

  const { key } = await ctx.params;
  const storageKey = key.join("/");
  const range = req.headers.get("range") ?? undefined;

  try {
    const object = await getObjectStream(storageKey, range);
    if (!object.Body) {
      return new Response("Not found", { status: 404 });
    }

    const headers = new Headers(servedContentHeaders(object.ContentType));
    if (object.ContentLength != null) headers.set("Content-Length", String(object.ContentLength));
    if (object.ContentRange) headers.set("Content-Range", object.ContentRange);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, max-age=3600");

    const webStream = object.Body.transformToWebStream();
    return new Response(webStream, { status: object.ContentRange ? 206 : 200, headers });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
