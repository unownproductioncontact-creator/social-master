"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { setVideoLanguage } from "@/lib/actions/social-accounts";
import { noAnswerMessage } from "@/lib/action-error";
import { VIDEO_LANGUAGES } from "@/lib/social-accounts";

const OPTIONS = [
  { value: "none", label: "Non indiquée" },
  ...Object.entries(VIDEO_LANGUAGES).map(([value, label]) => ({ value, label })),
];

/** Langue parlée dans les vidéos d'une chaîne YouTube (§47) : enregistrée dès qu'on la choisit. */
export function VideoLanguageSelect({ accountId, language }: { accountId: string; language: string | null }) {
  const [isPending, startTransition] = useTransition();
  const [value, setValue] = useState(language ?? "none");
  const id = `video-language-${accountId}`;

  function choose(next: string) {
    const previous = value;
    setValue(next);
    startTransition(async () => {
      try {
        const { error } = await setVideoLanguage(accountId, next);
        if (!error) {
          toast.success("Langue des vidéos enregistrée. Elle s’applique aux prochains envois.");
          return;
        }
        toast.error(error);
      } catch (err) {
        toast.error(noAnswerMessage(err, "Réessayez."));
      }
      setValue(previous);
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Label htmlFor={id} className="text-[12.5px]">
        Langue des vidéos
      </Label>
      <Select items={OPTIONS} value={value} onValueChange={(v) => choose(v as string)} disabled={isPending}>
        <SelectTrigger id={id} size="sm" className="min-w-[9rem] flex-1 text-[12.5px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
