"use client";

import { useState, useTransition, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { changePassword, signOutEverywhere, type AccountActionResult } from "@/lib/actions/account";
import { noAnswerMessage } from "@/lib/action-error";

const FIELDS = [
  { id: "current-password", label: "Mot de passe actuel", autoComplete: "current-password" },
  { id: "new-password", label: "Nouveau mot de passe", autoComplete: "new-password" },
  { id: "confirm-password", label: "Nouveau mot de passe, une seconde fois", autoComplete: "new-password" },
] as const;

const EMPTY = { "current-password": "", "new-password": "", "confirm-password": "" };

export function PasswordCard() {
  const [isPending, startTransition] = useTransition();
  const [values, setValues] = useState(EMPTY);
  const [revokeClaude, setRevokeClaude] = useState(false);

  function run(action: () => Promise<AccountActionResult>, success: string, noAnswerAdvice: string) {
    startTransition(async () => {
      try {
        const result = await action();
        if (result.error) {
          toast.error(result.error);
          return;
        }
        setValues(EMPTY);
        setRevokeClaude(false);
        toast.success(success);
      } catch (err) {
        toast.error(noAnswerMessage(err, noAnswerAdvice));
      }
    });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    // Pas de récupération par e-mail : une faute de frappe bloquerait l'accès au compte.
    if (values["new-password"] !== values["confirm-password"]) {
      toast.error("Les deux nouveaux mots de passe sont différents.");
      return;
    }
    run(
      () =>
        changePassword({
          currentPassword: values["current-password"],
          newPassword: values["new-password"],
          revokeClaude,
        }),
      "Mot de passe changé. Vos autres appareils sont déconnectés.",
      // La réponse perdue peut cacher un changement réussi : l'ancien mot de passe ne marcherait plus.
      "Votre mot de passe a peut-être changé : essayez d’abord le nouveau si l’app vous le demande."
    );
  }

  return (
    <Card className="max-w-md gap-0 py-0">
      <CardHeader className="border-b border-border py-0">
        <CardTitle className="px-0.5 py-3 text-[13.5px]">Mot de passe et connexions</CardTitle>
      </CardHeader>
      <CardContent className="py-3.5">
        <form onSubmit={handleSubmit} className="space-y-3.5">
          {FIELDS.map((field) => (
            <div key={field.id} className="space-y-1.5">
              <Label htmlFor={field.id} className="text-[12.5px] font-semibold text-foreground">
                {field.label}
              </Label>
              <Input
                id={field.id}
                type="password"
                autoComplete={field.autoComplete}
                required
                value={values[field.id]}
                onChange={(e) => setValues((v) => ({ ...v, [field.id]: e.target.value }))}
              />
            </div>
          ))}
          <p className="text-[12px] text-muted-foreground">
            8 caractères minimum, avec au moins une lettre et un chiffre. Changer le mot de passe déconnecte vos
            autres appareils.
          </p>
          <div className="flex items-start gap-2">
            <Checkbox
              id="revoke-claude"
              checked={revokeClaude}
              onCheckedChange={(checked) => setRevokeClaude(checked === true)}
            />
            <Label htmlFor="revoke-claude" className="text-[12.5px] leading-snug font-normal">
              Couper aussi les accès de Claude et de l&apos;envoi depuis le Mac (il faudra les autoriser à nouveau)
            </Label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={isPending}>
              Changer le mot de passe
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={isPending}
              onClick={() =>
                run(
                  () => signOutEverywhere({ revokeClaude }),
                  "Vos autres appareils sont déconnectés. Celui-ci reste connecté.",
                  "Réessayez."
                )
              }
            >
              Déconnecter partout
            </Button>
          </div>
          <p className="text-[12px] text-muted-foreground">
            « Déconnecter partout » garde votre mot de passe et cet appareil connecté ; tous les autres devront se
            reconnecter.
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
