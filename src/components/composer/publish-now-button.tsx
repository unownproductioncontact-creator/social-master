"use client";

import { useState } from "react";
import { Zap } from "lucide-react";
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
import { platformName } from "@/lib/social-accounts";

/** Où part la publication : réseau + compte, toujours nommés (plusieurs chaînes possibles, CLAUDE.md §44). */
export type PublishDestination = { platform: string; account: string | null };

function destinationName({ platform, account }: PublishDestination): string {
  return account ? `${platformName(platform)} (${account})` : platformName(platform);
}

/**
 * Bouton « Publier maintenant » + confirmation. La publication immédiate part sur-le-champ et, pour
 * Instagram/YouTube, est PUBLIQUE et irréversible → on demande confirmation (un simple clic ne doit pas
 * publier par erreur). Le composant ne gère ni l'appel serveur ni les toasts : il délègue à `onConfirm`
 * (le composer enregistre-puis-publie ; RetryPost relance un post en échec).
 */
export function PublishNowButton({
  onConfirm,
  disabled,
  destinations,
  label = "Publier maintenant",
  question = "Publier maintenant ?",
  size = "default",
  className,
}: {
  onConfirm: () => void;
  disabled?: boolean;
  destinations: PublishDestination[];
  label?: string;
  question?: string;
  size?: "default" | "sm";
  className?: string;
}) {
  const [open, setOpen] = useState(false);

  const publicNames = destinations.filter((d) => d.platform !== "TIKTOK").map(destinationName);
  const publicList =
    publicNames.length > 1 ? `${publicNames.slice(0, -1).join(", ")} et ${publicNames[publicNames.length - 1]}` : publicNames[0];
  const tiktok = destinations.find((d) => d.platform === "TIKTOK");

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button variant="outline" size={size} disabled={disabled} className={className} />}
      >
        <Zap className="size-4" />
        {label}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{question}</DialogTitle>
          <DialogDescription>
            La publication part <span className="font-medium text-foreground">immédiatement</span>.
            {publicNames.length > 0 && (
              <>
                {" "}
                En public, sans retour possible : <span className="font-medium text-foreground">{publicList}</span>.
              </>
            )}
            {tiktok && <> {destinationName(tiktok)} : brouillon dans vos notifications.</>}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Annuler</DialogClose>
          <Button
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            <Zap className="size-4" />
            {label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
