import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { decryptSession, getSessionCookie } from "@/lib/session";
import { db } from "@/lib/db";

/** Route qui efface un cookie périmé (impossible pendant le rendu d'une page), puis renvoie à la connexion. */
const EXPIRED_SESSION_PATH = "/api/session/expired";

/** Cookie signé et non expiré, puis compte relu en base. Une seule lecture par requête, partagée ci-dessous. */
const loadSession = cache(async () => {
  const session = await decryptSession(await getSessionCookie());
  if (!session) return { cookie: false, user: null } as const;

  const user = await db.user.findUnique({
    where: { id: session.userId },
    select: { id: true, email: true, name: true, timezone: true, sessionVersion: true },
  });
  // Version différente = mot de passe changé ou « Déconnecter partout » depuis ce cookie.
  if (!user || user.sessionVersion !== session.sessionVersion) return { cookie: true, user: null } as const;
  return { cookie: true, user } as const;
});

export const verifySession = cache(async () => {
  const { cookie, user } = await loadSession();
  // Cookie encore signé mais refusé : l'effacer d'abord, sinon le proxy (qui ne lit pas la base) renverrait
  // /login vers /dashboard en boucle.
  if (!user) redirect(cookie ? EXPIRED_SESSION_PATH : "/login");

  return { isAuth: true, userId: user.id };
});

/** Comme verifySession(), mais retourne null au lieu de rediriger — pour les routes/actions publiques. */
export const getOptionalSession = cache(async () => {
  const { user } = await loadSession();
  return user && { userId: user.id };
});

export const getCurrentUser = cache(async () => {
  await verifySession();
  const { user } = await loadSession();
  return user && { id: user.id, email: user.email, name: user.name, timezone: user.timezone };
});
