import { safeEqual } from "@/lib/mcp/oauth-core";

export type SignupAccess = "open" | "closed" | "wrong_code";

/**
 * Création de compte : fermée en production tant que `SIGNUP_CODE` n'est pas posé, sinon réservée à qui
 * donne ce code. Ouverte en local (développement, tests).
 */
export function signupAccess(code: unknown, env: { SIGNUP_CODE?: string; NODE_ENV?: string } = process.env): SignupAccess {
  const expected = env.SIGNUP_CODE?.trim();
  if (!expected) return env.NODE_ENV === "production" ? "closed" : "open";
  return typeof code === "string" && safeEqual(code.trim(), expected) ? "open" : "wrong_code";
}
