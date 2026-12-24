"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { sendTelegramTest, updateTelegramChat } from "@/lib/actions/settings";
import { noAnswerMessage } from "@/lib/action-error";

export function TelegramForm({ chatId, canTest }: { chatId: string | null; canTest: boolean }) {
  const [isPending, startTransition] = useTransition();
  const [value, setValue] = useState(chatId ?? "");

  function run(action: () => Promise<{ error?: string }>, success: string) {
    startTransition(async () => {
      try {
        const { error } = await action();
        if (error) toast.error(error);
        else toast.success(success);
      } catch (err) {
        toast.error(noAnswerMessage(err, "Réessayez."));
      }
    });
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <p className="font-medium">Recevoir les alertes sur votre Telegram :</p>
        <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
          <li>Ouvrez la conversation avec le bot de Social Master et envoyez-lui « /start ».</li>
          <li>
            Écrivez à <strong>@userinfobot</strong> : il répond avec votre identifiant (« Id », un nombre).
          </li>
          <li>Collez ce nombre ici, enregistrez, puis envoyez un message d’essai.</li>
        </ol>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="telegram-chat" className="text-[12.5px] font-semibold text-foreground">
          Identifiant de conversation
        </Label>
        <Input
          id="telegram-chat"
          inputMode="numeric"
          placeholder={canTest && !chatId ? "Conversation du serveur utilisée" : "123456789"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={isPending || value.trim() === (chatId ?? "")}
          onClick={() => run(() => updateTelegramChat(value), "Conversation enregistrée.")}
        >
          Enregistrer
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={isPending || !canTest}
          onClick={() => run(() => sendTelegramTest(), "Message d’essai envoyé : regardez Telegram.")}
        >
          Envoyer un message d’essai
        </Button>
      </div>
    </div>
  );
}
