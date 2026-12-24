"use server";

import * as z from "zod";
import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import { verifySession } from "@/lib/dal";
import { db } from "@/lib/db";
import { createSession } from "@/lib/session";
import { NewPasswordSchema, hashPassword } from "@/lib/password";
import { checkRateLimit, resetRateLimit } from "@/lib/rate-limit";

const PASSWORD_RATE_LIMIT = { max: 8, windowMs: 15 * 60 * 1000 };

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, { error: "Saisissez votre mot de passe actuel." }),
  newPassword: NewPasswordSchema,
  revokeClaude: z.boolean(),
});
const SignOutEverywhereSchema = z.object({ revokeClaude: z.boolean() });

export type AccountActionResult = { error?: string };

/**
 * Périme tous les cookies de connexion (la version inscrite dedans n'est plus la bonne) puis en redonne un à
 * l'appareil utilisé. Les accès Claude ont leurs propres jetons : ils ne sont coupés que si c'est demandé.
 */
async function endOtherSessions(userId: string, revokeClaude: boolean, passwordHash?: string): Promise<void> {
  const [user] = await db.$transaction([
    db.user.update({
      where: { id: userId },
      data: { sessionVersion: { increment: 1 }, passwordHash },
      select: { sessionVersion: true },
    }),
    ...(revokeClaude
      ? [
          db.oAuthToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
          // Un code accordé il y a quelques minutes, pas encore échangé, redonnerait un accès.
          db.oAuthAuthCode.deleteMany({ where: { userId, usedAt: null } }),
        ]
      : []),
  ]);
  await createSession(userId, user.sessionVersion);
  revalidatePath("/settings");
}

export async function changePassword(input: z.infer<typeof ChangePasswordSchema>): Promise<AccountActionResult> {
  const { userId } = await verifySession();
  const parsed = ChangePasswordSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Formulaire invalide." };
  const { currentPassword, newPassword, revokeClaude } = parsed.data;

  // Compté AVANT la vérification : des essais envoyés en même temps ne passent pas entre les mailles.
  const rateKey = `password:${userId}`;
  const limit = checkRateLimit(rateKey, PASSWORD_RATE_LIMIT);
  if (!limit.allowed) {
    const minutes = Math.max(1, Math.ceil((limit.retryAfterSec ?? 900) / 60));
    return { error: `Trop de tentatives, réessayez dans ${minutes} min.` };
  }

  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) return { error: "Mot de passe actuel incorrect." };
  resetRateLimit(rateKey);
  if (newPassword === currentPassword) return { error: "Choisissez un mot de passe différent de l'actuel." };

  await endOtherSessions(userId, revokeClaude, await hashPassword(newPassword));
  return {};
}

/** « Déconnecter partout » : tous les autres appareils devront se reconnecter, celui-ci reste connecté. */
export async function signOutEverywhere(input: z.infer<typeof SignOutEverywhereSchema>): Promise<AccountActionResult> {
  const { userId } = await verifySession();
  const parsed = SignOutEverywhereSchema.safeParse(input);
  if (!parsed.success) return { error: "Demande invalide." };

  await endOtherSessions(userId, parsed.data.revokeClaude);
  return {};
}
