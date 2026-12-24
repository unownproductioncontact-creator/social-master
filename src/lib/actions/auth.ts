"use server";

import * as z from "zod";
import bcrypt from "bcryptjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { createSession, deleteSession } from "@/lib/session";
import { checkRateLimit, isRateLimited, resetRateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/client-ip";
import { signupAccess } from "@/lib/signup-access";
import { safeNextPath } from "@/lib/safe-next-path";

const SALT_ROUNDS = 12;

// Connexion : seuls les ÉCHECS comptent. Limite serrée par visiteur (e-mail + IP), et plafond plus haut
// par e-mail toutes IP confondues : un tiers qui connaît l'adresse ne bloque pas le propriétaire en 8 essais.
const LOGIN_RATE_LIMIT = { max: 8, windowMs: 15 * 60 * 1000 };
const LOGIN_EMAIL_RATE_LIMIT = { max: 60, windowMs: 15 * 60 * 1000 };
/** Empreinte bcrypt sans mot de passe correspondant : même durée de réponse quand le compte n'existe pas. */
const DUMMY_HASH = "$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxMQJqhN8/LewdBPj4J/HS.iK8i";
const SIGNUP_RATE_LIMIT = { max: 10, windowMs: 60 * 60 * 1000 };
const SIGNUP_RATE_LIMIT_KEY = "signup";

// Message volontairement identique entre login et signup : ne jamais laisser un message de
// rate-limit trahir si l'email existe déjà (cohérent avec le message générique déjà utilisé par
// login() en cas d'échec, voir plus bas).
function rateLimitMessage(retryAfterSec: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  return `Trop de tentatives, réessayez dans ${minutes} min.`;
}

const SignupSchema = z.object({
  name: z.string().trim().min(1, { error: "Le nom est requis." }),
  email: z.email({ error: "Adresse email invalide." }).trim().toLowerCase(),
  password: z
    .string()
    .min(8, { error: "8 caractères minimum." })
    .regex(/[a-zA-Z]/, { error: "Doit contenir au moins une lettre." })
    .regex(/[0-9]/, { error: "Doit contenir au moins un chiffre." }),
});

const LoginSchema = z.object({
  email: z.email({ error: "Adresse email invalide." }).trim().toLowerCase(),
  password: z.string().min(1, { error: "Mot de passe requis." }),
});

export type AuthFormState =
  | {
      errors?: {
        name?: string[];
        email?: string[];
        password?: string[];
        code?: string[];
      };
      message?: string;
    }
  | undefined;

export async function signup(_state: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const signupLimit = checkRateLimit(SIGNUP_RATE_LIMIT_KEY, SIGNUP_RATE_LIMIT);
  if (!signupLimit.allowed) {
    return { message: rateLimitMessage(signupLimit.retryAfterSec ?? 3600) };
  }

  // Inscription sur invitation (SIGNUP_CODE) : la page reste publique, la création de compte non.
  const access = signupAccess(formData.get("code"));
  if (access === "closed") return { message: "Les inscriptions sont fermées pour le moment." };
  if (access === "wrong_code") return { errors: { code: ["Code d'invitation invalide."] } };

  const validated = SignupSchema.safeParse({
    name: formData.get("name"),
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!validated.success) {
    return { errors: z.flattenError(validated.error).fieldErrors };
  }

  const { name, email, password } = validated.data;

  const existing = await db.user.findUnique({ where: { email } });
  if (existing) {
    // Message volontairement générique (pas d'erreur ciblée sur le champ email) : ne jamais
    // confirmer qu'un email est déjà pris, même par un timing/formulaire différent — aligné sur
    // le message générique de login() ci-dessous plutôt que sur l'ancien "Un compte existe déjà
    // avec cet email." qui divulguait l'information.
    return { message: "Impossible de créer le compte avec ces informations." };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const user = await db.user.create({
    data: { name, email, passwordHash },
    select: { id: true },
  });

  await createSession(user.id);
  redirect("/dashboard");
}

export async function login(_state: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const validated = LoginSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!validated.success) {
    return { errors: z.flattenError(validated.error).fieldErrors };
  }

  const { email, password } = validated.data;

  const perVisitor = `login:${email}:${clientIp(await headers())}`;
  const perEmail = `login:${email}`;
  const blocked = [isRateLimited(perVisitor, LOGIN_RATE_LIMIT), isRateLimited(perEmail, LOGIN_EMAIL_RATE_LIMIT)].find(
    (limit) => !limit.allowed
  );
  if (blocked) return { message: rateLimitMessage(blocked.retryAfterSec ?? 900) };

  const user = await db.user.findUnique({ where: { email } });
  const passwordMatches = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !passwordMatches) {
    checkRateLimit(perVisitor, LOGIN_RATE_LIMIT);
    checkRateLimit(perEmail, LOGIN_EMAIL_RATE_LIMIT);
    return { message: "Email ou mot de passe incorrect." };
  }
  resetRateLimit(perVisitor);

  await createSession(user.id);
  redirect(safeNextPath(formData.get("next")) ?? "/dashboard");
}

export async function logout(): Promise<void> {
  await deleteSession();
  redirect("/login");
}
