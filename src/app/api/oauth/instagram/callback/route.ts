import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/dal";
import { consumeOAuthState } from "@/lib/oauth-state";
import { ADD_ANOTHER, consumeOAuthIntent } from "@/lib/oauth-intent";
import { db } from "@/lib/db";
import { encryptToken } from "@/lib/crypto";
import {
  exchangeCodeForShortLivedToken,
  exchangeForLongLivedToken,
  fetchInstagramProfile,
  mapInstagramAccountType,
} from "@/lib/providers/instagram";
import { appUrl } from "@/lib/app-url";
import { insightsScopeStatus } from "@/lib/instagram-stats";
import { requestInstagramStats } from "@/lib/instagram-stats-queue";

function redirectToConnections(req: NextRequest, status: "connected" | "error" | "other_account", detail?: string) {
  // req.nextUrl.origin reflète l'hôte interne vu par Next.js (ex. localhost:10000 sur Render,
  // derrière son proxy) et non le domaine public — utiliser APP_URL, jamais l'origin de la requête.
  const url = new URL("/connections", appUrl());
  url.searchParams.set("instagram", status);
  if (detail) url.searchParams.set("detail", detail);
  return NextResponse.redirect(url);
}

export async function GET(req: NextRequest) {
  const session = await verifySession();

  const searchParams = req.nextUrl.searchParams;
  const error = searchParams.get("error") || searchParams.get("error_reason");
  if (error) {
    return redirectToConnections(req, "error", "Autorisation refusée sur Instagram.");
  }

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const intent = await consumeOAuthIntent("instagram");
  const stateValid = await consumeOAuthState("instagram", state);
  if (!stateValid || !code) {
    return redirectToConnections(req, "error", "Requête invalide ou expirée, réessayez.");
  }

  try {
    const shortLived = await exchangeCodeForShortLivedToken(code);
    // Liste vide = inconnue : on laisse passer, la publication dira si le droit manque.
    const permissions = shortLived.permissions ?? [];
    if (permissions.length > 0 && !permissions.includes("instagram_business_content_publish")) {
      return redirectToConnections(
        req,
        "error",
        "Autorisation de publier non accordée : recommencez en laissant tous les accès activés sur l'écran d'Instagram."
      );
    }
    const longLived = await exchangeForLongLivedToken(shortLived.access_token);
    const profile = await fetchInstagramProfile(longLived.access_token);

    const expiresAt = new Date(Date.now() + longLived.expires_in * 1000);
    const accessTokenEnc = encryptToken(longLived.access_token);

    const existing = await db.socialAccount.findUnique({
      where: { platform_platformAccountId: { platform: "INSTAGRAM", platformAccountId: profile.user_id } },
    });

    if (existing && existing.userId !== session.userId) {
      return redirectToConnections(req, "error", "Ce compte Instagram est déjà connecté à un autre utilisateur.");
    }

    const account = await db.socialAccount.upsert({
      where: { platform_platformAccountId: { platform: "INSTAGRAM", platformAccountId: profile.user_id } },
      create: {
        userId: session.userId,
        platform: "INSTAGRAM",
        platformAccountId: profile.user_id,
        username: profile.username,
        displayName: profile.name,
        avatarUrl: profile.profile_picture_url,
        accountType: mapInstagramAccountType(profile.account_type),
        accessTokenEnc,
        tokenExpiresAt: expiresAt,
        grantedScopes: permissions,
        status: "ACTIVE",
        lastCheckedAt: new Date(),
      },
      update: {
        username: profile.username,
        displayName: profile.name,
        avatarUrl: profile.profile_picture_url,
        accountType: mapInstagramAccountType(profile.account_type),
        accessTokenEnc,
        tokenExpiresAt: expiresAt,
        grantedScopes: permissions,
        status: "ACTIVE",
        lastCheckedAt: new Date(),
      },
    });

    await db.activityLog.create({
      data: {
        userId: session.userId,
        entityType: "SocialAccount",
        entityId: profile.user_id,
        action: "instagram_connected",
        detail: { username: profile.username },
      },
    });

    // Statistiques autorisées : premier relevé tout de suite plutôt qu'au prochain passage (6 h) — §43.
    if (insightsScopeStatus(account.grantedScopes) !== "missing") {
      await requestInstagramStats(account.id);
    }

    // Mauvais compte ouvert chez Instagram : le dire tout de suite, avec quoi faire.
    const howToSwitch = "Sur instagram.com, déconnectez-vous (ou passez sur l'autre compte), puis recommencez.";
    if (intent === ADD_ANOTHER && existing) {
      return redirectToConnections(
        req,
        "other_account",
        `Instagram a renvoyé @${profile.username}, déjà connecté : aucun compte n'a été ajouté. ${howToSwitch}`
      );
    }
    if (intent && intent !== ADD_ANOTHER && intent !== account.id) {
      const wanted = await db.socialAccount.findFirst({ where: { id: intent, userId: session.userId } });
      if (wanted) {
        return redirectToConnections(
          req,
          "other_account",
          `Instagram a renvoyé @${profile.username} : c'est ce compte qui a été connecté, pas @${wanted.username}. ${howToSwitch}`
        );
      }
    }

    return redirectToConnections(req, "connected", `Compte Instagram @${profile.username} connecté.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erreur inconnue";
    await db.activityLog.create({
      data: {
        userId: session.userId,
        entityType: "SocialAccount",
        entityId: "instagram",
        action: "instagram_connect_failed",
        detail: { message },
      },
    });
    return redirectToConnections(req, "error", "La connexion à Instagram a échoué.");
  }
}
