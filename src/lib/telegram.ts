import "server-only";

/** Notifie via le bot Telegram configuré. N'échoue jamais bruyamment : une notification ratée ne doit pas casser un job. */
export async function notifyTelegram(message: string, _options?: { userId?: string }): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message }),
    });
  } catch (err) {
    console.error("[telegram] notification échouée", err);
  }
}
