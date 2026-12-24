import * as z from "zod";
import bcrypt from "bcryptjs";

const SALT_ROUNDS = 12;

/** Règles d'un nouveau mot de passe : les mêmes à l'inscription et dans Paramètres. */
export const NewPasswordSchema = z
  .string()
  .min(8, { error: "8 caractères minimum." })
  .regex(/[a-zA-Z]/, { error: "Doit contenir au moins une lettre." })
  .regex(/[0-9]/, { error: "Doit contenir au moins un chiffre." });

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}
