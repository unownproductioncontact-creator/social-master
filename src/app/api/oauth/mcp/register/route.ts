import { NextRequest } from "next/server";
import { isAcceptableRedirectUri } from "@/lib/mcp/oauth-core";
import { registerClient } from "@/lib/mcp/oauth-store";
import { jsonResponse, preflight, readTextLimited } from "@/lib/mcp/http";
import { checkRateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/client-ip";

const MAX_BODY_BYTES = 16 * 1024;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Enregistrement dynamique de client (RFC 7591), utilisé par Claude à l'ajout du connecteur.
 * Ouvert par nature : enregistrer un client ne donne AUCUN accès — il faut encore que l'utilisateur
 * se connecte et consente explicitement sur /oauth/authorize. Limité en fréquence (par IP et au
 * total) et en taille ; les clients jamais utilisés sont purgés chaque jour (purgeExpiredOAuth).
 */
export async function POST(req: NextRequest) {
  // Par IP d'abord : un seul visiteur insistant n'épuise pas la limite commune à tous.
  if (
    !checkRateLimit(`oauth-register:${clientIp(req.headers)}`, { max: 20, windowMs: HOUR_MS }).allowed ||
    !checkRateLimit("oauth-register", { max: 100, windowMs: HOUR_MS }).allowed
  ) {
    return jsonResponse({ error: "too_many_requests" }, 429);
  }

  const text = await readTextLimited(req, MAX_BODY_BYTES);
  if (text === null) {
    return jsonResponse({ error: "invalid_client_metadata", error_description: "Corps trop volumineux." }, 413);
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) throw new Error("objet attendu");
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "invalid_client_metadata", error_description: "Corps JSON invalide." }, 400);
  }

  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === "string") : [];
  if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAcceptableRedirectUri)) {
    return jsonResponse({ error: "invalid_redirect_uri", error_description: "redirect_uris : claude.ai, claude.com ou une application locale (localhost)." }, 400);
  }

  const name = (typeof body.client_name === "string" ? body.client_name : "").trim().slice(0, 100) || "Client MCP";
  const requestedMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
  const client = await registerClient({ name, redirectUris, tokenEndpointAuthMethod: requestedMethod });

  return jsonResponse(
    {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      ...(client.clientSecret ? { client_secret: client.clientSecret, client_secret_expires_at: 0 } : {}),
    },
    201
  );
}

export function OPTIONS() {
  return preflight();
}
