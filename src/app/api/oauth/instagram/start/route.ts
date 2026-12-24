import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/dal";
import { createOAuthState } from "@/lib/oauth-state";
import { ADD_ANOTHER, saveOAuthIntent } from "@/lib/oauth-intent";
import { buildInstagramAuthorizeUrl } from "@/lib/providers/instagram";
import { appUrl } from "@/lib/app-url";

/** `?another=1` : ajouter un autre compte ; `?account=<id>` : reconnecter celui-là (plusieurs comptes). */
export async function GET(req: NextRequest) {
  await verifySession();

  try {
    const state = await createOAuthState("instagram");
    const params = req.nextUrl.searchParams;
    const intent = params.has("another") ? ADD_ANOTHER : params.get("account");
    await saveOAuthIntent("instagram", intent);
    const url = new URL(buildInstagramAuthorizeUrl(state));
    // Sans ce paramètre (doc Meta « Business Login for Instagram »), Instagram reprend en silence le compte
    // ouvert dans le navigateur : on ne pouvait ni ajouter ni reconnecter l'autre.
    if (intent) url.searchParams.set("force_reauth", "true");
    return NextResponse.redirect(url);
  } catch (err) {
    // Pas de page 500 brute : retour sur /connections, qui sait déjà afficher l'alerte.
    console.error("[oauth:instagram:start]", err);
    const detail =
      err instanceof Error && err.message.includes("manquants")
        ? "Pas encore disponible : l'application développeur Meta n'est pas configurée sur le serveur (META_APP_ID / META_APP_SECRET). Cette étape viendra une fois le domaine définitif actif."
        : "Erreur inattendue au démarrage de la connexion Instagram.";
    const url = new URL("/connections", appUrl());
    url.searchParams.set("instagram", "error");
    url.searchParams.set("detail", detail);
    return NextResponse.redirect(url);
  }
}
