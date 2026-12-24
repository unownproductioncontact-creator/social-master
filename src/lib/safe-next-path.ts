const BASE = "http://interne.invalid";

/**
 * Page de retour après connexion (?next=) : chemin RELATIF à l'app uniquement. Résolu comme le ferait le
 * navigateur (qui ignore tabulations et retours à la ligne) : « /<tab>/evil.example » est bien externe.
 */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  const path = `${url.pathname}${url.search}`;
  // « /./ /evil.example » se résout en « //evil.example », externe une fois renvoyé au navigateur.
  return path.startsWith("//") ? null : path;
}
