/**
 * Adresse IP du visiteur, pour les limites de fréquence. Render passe par Cloudflare, qui pose lui-même
 * `CF-Connecting-IP` (une valeur envoyée par le visiteur est écrasée) ; `X-Forwarded-For`, dont le début
 * est librement choisi par le visiteur, ne sert qu'en repli. À combiner avec une limite globale.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  return headers.get("cf-connecting-ip")?.trim() || headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}
