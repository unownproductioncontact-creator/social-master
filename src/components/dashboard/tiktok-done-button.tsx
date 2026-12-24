"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { markTikTokFinalizedAction } from "@/lib/actions/posts";
import { noAnswerMessage } from "@/lib/action-error";

/** « C'est fait » : le brouillon a été publié depuis l'app TikTok, il quitte la liste « TikTok à finaliser ». */
export function TikTokDoneButton({ targetId }: { targetId: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  function handleDone() {
    startTransition(async () => {
      try {
        const result = await markTikTokFinalizedAction(targetId);
        if (result.error) toast.error(result.error);
        router.refresh();
      } catch (err) {
        toast.error(noAnswerMessage(err, "Réessayez."));
      }
    });
  }

  return (
    <Button type="button" variant="outline" size="sm" className="text-[12.5px]" disabled={isPending} onClick={handleDone}>
      <Check className="size-3.5" />
      C’est fait
    </Button>
  );
}
