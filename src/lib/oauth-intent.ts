import "server-only";
import { cookies } from "next/headers";

/**
 * Ce que l'utilisateur voulait en partant se connecter : ajouter un AUTRE compte, ou reconnecter CE compte.
 * Le réseau peut renvoyer le compte ouvert dans le navigateur ; au retour, on compare et on le dit.
 */
export const ADD_ANOTHER = "another";

const cookieName = (provider: string) => `oauth_intent_${provider}`;

/** `intent` : ADD_ANOTHER, identifiant du compte à reconnecter, ou null (première connexion). */
export async function saveOAuthIntent(provider: string, intent: string | null): Promise<void> {
  const store = await cookies();
  if (!intent) {
    store.delete(cookieName(provider));
    return;
  }
  store.set(cookieName(provider), intent, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 10 * 60, // comme l'état OAuth
    path: "/",
  });
}

export async function consumeOAuthIntent(provider: string): Promise<string | null> {
  const store = await cookies();
  const intent = store.get(cookieName(provider))?.value ?? null;
  store.delete(cookieName(provider));
  return intent;
}
