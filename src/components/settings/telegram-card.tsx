import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/status-badge";
import { TelegramForm } from "@/components/settings/telegram-form";
import { telegramSettingsFor } from "@/lib/telegram";

/** Alertes Telegram : état réel, réglage de la conversation et message d'essai. */
export async function TelegramCard({ userId }: { userId: string }) {
  const { active, botConfigured, chatId } = await telegramSettingsFor(userId);

  return (
    <Card className="max-w-md gap-0 py-0">
      <CardHeader className="border-b border-border py-0">
        <CardTitle className="px-0.5 py-3 text-[13.5px]">Alertes Telegram</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 py-3.5 text-[12.5px]">
        {active ? (
          <StatusBadge tone="ok">Alertes actives</StatusBadge>
        ) : (
          <p className="font-medium text-destructive">
            {botConfigured
              ? "Aucune alerte n’est envoyée : indiquez votre conversation Telegram ci-dessous."
              : "Aucune alerte n’est envoyée : le bot n’est pas configuré."}
          </p>
        )}
        <p className="text-muted-foreground">
          Vous êtes prévenu quand une publication échoue, quand un compte est à reconnecter et quand un brouillon TikTok
          vous attend.
        </p>
        {!botConfigured && (
          <div className="space-y-1">
            <p className="font-medium">Créer le bot (une seule fois, par la personne qui gère le serveur) :</p>
            <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
              <li>
                Dans Telegram, écrivez <code>/newbot</code> à <strong>@BotFather</strong> et suivez ses questions : il donne un
                jeton.
              </li>
              <li>
                Dans Render, page « Environment », collez ce jeton dans <code>TELEGRAM_BOT_TOKEN</code> et enregistrez.
              </li>
            </ol>
          </div>
        )}
        <TelegramForm chatId={chatId} canTest={active} />
      </CardContent>
    </Card>
  );
}
