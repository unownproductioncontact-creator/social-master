"use client";

import { useState, useTransition, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { noAnswerMessage } from "@/lib/action-error";
import { cn } from "@/lib/utils";

type ActionResult = { error?: string } | void;

/**
 * Bouton « Supprimer » qui ouvre une confirmation avant d'exécuter une Server Action.
 * `onConfirm` est une action serveur (souvent liée à un id via `.bind(null, id)`) : si elle renvoie
 * `{ error }`, le message s'affiche en toast et la boîte se ferme ; sinon c'est un succès (une action
 * qui redirige navigue directement). Corrige le cas où une suppression échouait en silence.
 */
export function ConfirmDeleteButton({
  onConfirm,
  title,
  description,
  triggerLabel = "Supprimer",
  confirmLabel = "Supprimer",
  successMessage,
  triggerClassName,
  triggerFullWidth = false,
  triggerVariant = "ghost",
  confirmVariant = "destructive",
  pendingLabel = "Suppression…",
}: {
  onConfirm: () => Promise<ActionResult>;
  title: string;
  description: ReactNode;
  triggerLabel?: string;
  confirmLabel?: string;
  successMessage?: string;
  triggerClassName?: string;
  triggerFullWidth?: boolean;
  /** Pour une confirmation qui ne supprime rien (ex. fusion de comptes). */
  triggerVariant?: "ghost" | "default";
  confirmVariant?: "destructive" | "default";
  pendingLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();

  function handleConfirm() {
    startTransition(async () => {
      try {
        const result = await onConfirm();
        if (result && "error" in result && result.error) toast.error(result.error);
        else if (successMessage) toast.success(successMessage);
      } catch (err) {
        toast.error(noAnswerMessage(err, "Rechargez la page pour voir si c’est fait."));
      }
      setOpen(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            variant={triggerVariant}
            size="sm"
            className={cn(triggerFullWidth && "w-full", triggerClassName)}
          />
        }
      >
        {triggerLabel}
      </DialogTrigger>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Annuler</DialogClose>
          <Button variant={confirmVariant} onClick={handleConfirm} disabled={isPending}>
            {isPending ? pendingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
