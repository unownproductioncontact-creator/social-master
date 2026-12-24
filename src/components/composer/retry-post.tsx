"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Label } from "@/components/ui/label";
import { PublishNowButton, type PublishDestination } from "@/components/composer/publish-now-button";
import { retryPostAction } from "@/lib/actions/posts";
import { noAnswerMessage } from "@/lib/action-error";

export const ALREADY_ONLINE_QUESTION = "Avez-vous vérifié qu’il n’est pas déjà en ligne ?";

/**
 * « Publier quand même » / « Choisir une date » pour un post jamais parti (`late`) ou interrompu en route
 * (`check` : peut-être déjà en ligne, on demande de vérifier avant de renvoyer). Voir retryKind.
 */
export function RetryPost({
  postId,
  kind,
  timezone,
  destinations,
}: {
  postId: string;
  kind: "late" | "check";
  timezone: string;
  /** Réseaux qui repartiront (ceux déjà publiés ne le sont jamais une 2e fois). */
  destinations: PublishDestination[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [pickingDate, setPickingDate] = useState(false);
  const [dateTime, setDateTime] = useState("");
  const [checked, setChecked] = useState(false);

  function retry(scheduledAtLocal?: string) {
    startTransition(async () => {
      try {
        const result = await retryPostAction({ postId, timezone, scheduledAtLocal });
        if (result.error) toast.error(result.error);
        else toast.success(scheduledAtLocal ? "Post reprogrammé." : "Publication lancée — elle part maintenant.");
        router.refresh();
      } catch (err) {
        toast.error(noAnswerMessage(err));
      }
    });
  }

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-2">
        <PublishNowButton
          label="Publier quand même"
          question={kind === "check" ? ALREADY_ONLINE_QUESTION : "Publier maintenant ?"}
          size="sm"
          disabled={isPending}
          destinations={destinations}
          onConfirm={() => retry()}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isPending}
          aria-expanded={pickingDate}
          onClick={() => setPickingDate((v) => !v)}
        >
          <CalendarClock />
          Choisir une date
        </Button>
      </div>
      {pickingDate && (
        <div className="space-y-2.5 rounded-md border border-border p-3">
          <Label htmlFor={`retry-at-${postId}`} className="text-xs font-semibold">
            Nouvelle date et heure ({timezone})
          </Label>
          <DateTimePicker id={`retry-at-${postId}`} value={dateTime} onChange={setDateTime} timezone={timezone} />
          {kind === "check" && (
            <div className="flex items-start gap-2">
              <Checkbox
                id={`retry-checked-${postId}`}
                checked={checked}
                onCheckedChange={(value) => setChecked(value === true)}
              />
              <Label htmlFor={`retry-checked-${postId}`} className="text-[12.5px] leading-snug font-normal">
                J’ai vérifié qu’il n’est pas déjà en ligne.
              </Label>
            </div>
          )}
          <Button
            type="button"
            size="sm"
            disabled={isPending || !dateTime || (kind === "check" && !checked)}
            onClick={() => retry(dateTime)}
          >
            {isPending ? "Programmation…" : "Programmer"}
          </Button>
        </div>
      )}
    </div>
  );
}
