import "server-only";
import { db } from "@/lib/db";

export type TelegramResult = { sent: boolean; reason?: string };

const NOT_CONFIGURED = "Le bot Telegram n'est pas configuré sur le serveur.";
const NO_CHAT = "Aucune conversation Telegram n'est enregistrée pour ce compte.";

/** Propriétaire du bot = premier compte créé dans l'app. */
async function ownerOfBot() {
  return db.user.findFirst({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, telegramChatId: true },
  });
}

/**
 * Conversation à prévenir. TELEGRAM_CHAT_ID est celle du propriétaire : jamais utilisée pour un autre
 * utilisateur, dont les légendes et les échecs ne le regardent pas. Sans utilisateur = alerte technique.
 */
async function chatIdFor(userId?: string): Promise<string | null> {
  const serverChat = process.env.TELEGRAM_CHAT_ID || null;
  if (!userId) return serverChat ?? (await ownerOfBot())?.telegramChatId ?? null;
  const user = await db.user.findUnique({ where: { id: userId }, select: { telegramChatId: true } });
  if (user?.telegramChatId) return user.telegramChatId;
  return serverChat && (await ownerOfBot())?.id === userId ? serverChat : null;
}

/** Refus de Telegram → raison utile à l'utilisateur. */
function refusal(status: number, description: string): string {
  if (status === 401 || status === 404) return "Telegram refuse le jeton du bot : vérifiez TELEGRAM_BOT_TOKEN.";
  if (/chat not found/i.test(description)) {
    return "Conversation introuvable : envoyez d'abord « /start » au bot, puis vérifiez l'identifiant.";
  }
  if (status === 403) return "Le bot n'a pas le droit de vous écrire : envoyez-lui « /start » dans Telegram (ou débloquez-le).";
  if (status === 429) return "Telegram limite les envois pour l'instant : réessayez dans quelques minutes.";
  return `Telegram a refusé le message (code ${status}).`;
}

/**
 * Prévient par le bot Telegram. Ne lève JAMAIS : une notification ratée ne doit pas casser un job. Le
 * résultat dit si le message est vraiment parti (Telegram répond aussi en erreur sans que fetch échoue).
 */
export async function notifyTelegram(message: string, options?: { userId?: string }): Promise<TelegramResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { sent: false, reason: NOT_CONFIGURED };

  try {
    const chatId = await chatIdFor(options?.userId);
    if (!chatId) return { sent: false, reason: NO_CHAT };

    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { sent: true };
    const body = (await res.json().catch(() => null)) as { description?: unknown } | null;
    const reason = refusal(res.status, typeof body?.description === "string" ? body.description : "");
    console.error(`[telegram] message refusé (${res.status}) : ${reason}`);
    return { sent: false, reason };
  } catch (err) {
    // Texte seulement, jeton masqué : l'adresse appelée contient le jeton du bot et certaines erreurs la citent.
    const text = (err instanceof Error ? err.message : String(err)).replaceAll(token, "***");
    console.error(`[telegram] notification échouée : ${text}`);
    return { sent: false, reason: "Telegram ne répond pas : réessayez dans quelques minutes." };
  }
}

export type TelegramSettings = {
  /** Le bot existe et une conversation est connue pour cet utilisateur. */
  active: boolean;
  botConfigured: boolean;
  /** Identifiant enregistré par l'utilisateur (null = aucun, ou conversation du serveur). */
  chatId: string | null;
};

/** État réel des alertes d'un utilisateur, pour Paramètres. */
export async function telegramSettingsFor(userId: string): Promise<TelegramSettings> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { telegramChatId: true } });
  const botConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN);
  return {
    active: botConfigured && (await chatIdFor(userId)) !== null,
    botConfigured,
    chatId: user?.telegramChatId ?? null,
  };
}

/**
 * Enregistre la conversation d'un utilisateur (vide = retirer). Une conversation déjà utilisée par quelqu'un
 * d'autre est refusée : sinon un compte pourrait écrire dans le fil d'un autre.
 */
export async function setTelegramChat(userId: string, raw: string): Promise<{ error?: string }> {
  const chatId = raw.trim() || null;
  if (chatId && !/^-?\d{4,20}$/.test(chatId)) {
    return { error: "L'identifiant de conversation est un nombre (ex. 123456789)." };
  }
  if (chatId) {
    const taken = await db.user.count({ where: { telegramChatId: chatId, id: { not: userId } } });
    const ownersChat = chatId === process.env.TELEGRAM_CHAT_ID && (await ownerOfBot())?.id !== userId;
    if (taken > 0 || ownersChat) return { error: "Cette conversation est déjà utilisée par un autre compte." };
  }
  await db.user.update({ where: { id: userId }, data: { telegramChatId: chatId } });
  return {};
}
