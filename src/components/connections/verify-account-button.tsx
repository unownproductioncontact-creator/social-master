"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { verifySocialAccount } from "@/lib/actions/social-accounts";
import { noAnswerMessage } from "@/lib/action-error";

/** « Vérifier » : dit si le compte répond, et sinon pourquoi (compte refusé, ou réseau en panne). */
export function VerifyAccountButton({ accountId }: { accountId: string }) {
  const [isPending, startTransition] = useTransition();

  function handleClick() {
    startTransition(async () => {
      try {
        const { ok, message } = await verifySocialAccount(accountId);
        if (ok) toast.success(message);
        else toast.error(message);
      } catch (err) {
        toast.error(noAnswerMessage(err, "Réessayez."));
      }
    });
  }

  return (
    <Button type="button" variant="outline" size="sm" className="text-[12.5px]" disabled={isPending} onClick={handleClick}>
      {isPending ? "Vérification…" : "Vérifier"}
    </Button>
  );
}
