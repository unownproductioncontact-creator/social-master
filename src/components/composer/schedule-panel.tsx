"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { formatInTimeZone } from "date-fns-tz";
import { Button } from "@/components/ui/button";
import { ConfirmDeleteButton } from "@/components/ui/confirm-delete-button";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { StatusBadge, postStatusTone, postStatusLabel } from "@/components/ui/status-badge";
import { PlatformChip, platformLabel } from "@/components/ui/platform-chip";
import { unschedulePostAction, reschedulePostAction } from "@/lib/actions/posts";
import { AccountWarningNote } from "@/components/composer/account-warning-note";
import { ALREADY_ONLINE_QUESTION, RetryPost } from "@/components/composer/retry-post";
import { isWaiting, mustCheckOnline, retryKind } from "@/lib/post-attention";
import { noAnswerMessage } from "@/lib/action-error";

type TargetStatus = {
  id: string;
  platform: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  platformPostUrl: string | null;
  /** Horaire effectif propre à cette cible (peut différer de Post.scheduledAt, ex. IG à H+5min). */
  scheduledAt: Date | null;
  /** Nom du compte de la cible (§44), affiché à côté de la plateforme. */
  accountLabel?: string | null;
  /** Connexion du compte à refaire (accountWarning), null si tout va bien. */
  accountWarning?: string | null;
};

/** Format `datetime-local` (valeur d'un <input type="datetime-local">). */
const DATETIME_LOCAL_FORMAT = "yyyy-MM-dd'T'HH:mm";

/** Une ligne de cible (puce plateforme + statut + lien éventuel), pour tous les statuts. */
function TargetRow({
  target,
  fallbackScheduledAt,
  timezone,
}: {
  target: TargetStatus;
  fallbackScheduledAt: Date | null;
  timezone: string;
}) {
  const effective = target.scheduledAt ?? fallbackScheduledAt;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
        <PlatformChip
          platform={target.platform}
          account={target.accountLabel}
          time={effective ? formatInTimeZone(effective, timezone, "HH:mm") : undefined}
        />
        <div className="flex items-center gap-2">
          <StatusBadge tone={postStatusTone(target.status)}>{postStatusLabel(target.status)}</StatusBadge>
          {target.platformPostUrl && (
            <a href={target.platformPostUrl} target="_blank" rel="noreferrer" className="text-xs font-semibold text-primary underline-offset-4 hover:underline">
              Voir
            </a>
          )}
        </div>
      </div>
      {target.accountWarning && !["PUBLISHED", "SENT_TO_INBOX"].includes(target.status) && (
        <AccountWarningNote message={target.accountWarning} />
      )}
    </div>
  );
}

/** Liste complète des cibles + bandeau d'erreurs. */
function TargetList({ targets, scheduledAt, timezone }: { targets: TargetStatus[]; scheduledAt: Date | null; timezone: string }) {
  return (
    <div className="space-y-2">
      {targets.map((target) => (
        <TargetRow key={target.id} target={target} fallbackScheduledAt={scheduledAt} timezone={timezone} />
      ))}
      {targets.some((t) => t.errorMessage) && (
        <div className="space-y-1 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
          {targets
            .filter((t) => t.errorMessage)
            .map((t) => (
              <p key={t.id}>
                {platformLabel(t.platform)} : {t.errorMessage}
              </p>
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * Programmation d'un post DÉJÀ programmé, publié ou en échec. Un brouillon se programme depuis le
 * formulaire (PostComposerForm), qui enregistre d'abord ce qui est à l'écran ; ce panneau n'y montre que
 * ce qui a déjà été transmis (post partiellement publié repassé en brouillon).
 */
export function SchedulePanel({
  postId,
  postStatus,
  scheduledAt,
  timezone,
  targets,
}: {
  postId: string;
  postStatus: string;
  scheduledAt: Date | null;
  timezone: string;
  targets: TargetStatus[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const defaultValue = scheduledAt ? formatInTimeZone(scheduledAt, timezone, DATETIME_LOCAL_FORMAT) : "";

  // Repli « Modifier l'horaire » (P2-4, SCHEDULED uniquement) : replié par défaut, pré-rempli à
  // l'ouverture avec l'horaire actuel (même valeur que `defaultValue`).
  const [isEditingSchedule, setIsEditingSchedule] = useState(false);
  const [rescheduleValue, setRescheduleValue] = useState(defaultValue);

  function handleUnschedule() {
    startTransition(async () => {
      try {
        const result = await unschedulePostAction(postId);
        if (result.error) {
          toast.error(result.error);
          return;
        }
        toast.success("Programmation annulée, le post redevient un brouillon.");
        router.refresh();
      } catch (err) {
        toast.error(noAnswerMessage(err, "Rechargez la page pour voir l’état du post."));
      }
    });
  }

  function handleOpenReschedule() {
    setRescheduleValue(defaultValue);
    setIsEditingSchedule(true);
  }

  function handleReschedule() {
    startTransition(async () => {
      try {
        const result = await reschedulePostAction({ postId, scheduledAtLocal: rescheduleValue, timezone });
        if (result.error) {
          toast.error(result.error);
          return;
        }
        toast.success("Horaire mis à jour.");
        setIsEditingSchedule(false);
        router.refresh();
      } catch (err) {
        toast.error(noAnswerMessage(err, "Rechargez la page pour voir l’état du post."));
      }
    });
  }

  if (postStatus === "DRAFT") {
    const servedTargets = targets.filter((t) => t.status !== "PENDING" && t.status !== "FAILED");
    if (servedTargets.length === 0) return null;
    return (
      <Card className="gap-0 py-0">
        <h3 className="border-b border-border px-[15px] py-3 text-[13.5px] font-semibold">Déjà transmis</h3>
        <CardContent className="space-y-3 py-3.5">
          <TargetList targets={servedTargets} scheduledAt={scheduledAt} timezone={timezone} />
          {/* YouTube a refusé l'annulation quand le post est repassé en brouillon : la vidéo sortirait seule. */}
          {servedTargets.some((t) => t.status === "PLATFORM_SCHEDULED") && (
            <Button variant="outline" size="sm" onClick={handleUnschedule} disabled={isPending}>
              Annuler la programmation
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  const retry = retryKind(targets);

  /** Repasse le post en brouillon. Cela efface le motif de l'échec : s'il est peut-être déjà en ligne, on demande avant. */
  function unscheduleButton(label: string) {
    return mustCheckOnline(targets) ? (
      <ConfirmDeleteButton
        onConfirm={async () => {
          const result = await unschedulePostAction(postId);
          if (!result.error) router.refresh();
          return result;
        }}
        title={ALREADY_ONLINE_QUESTION}
        description="Le post redevient un brouillon à corriger. S’il est déjà en ligne, le programmer de nouveau le publierait une deuxième fois."
        triggerLabel={label}
        confirmLabel="Oui, repasser en brouillon"
        confirmVariant="default"
        pendingLabel="Un instant…"
        successMessage="Le post redevient un brouillon."
      />
    ) : (
      <Button variant="ghost" size="sm" onClick={handleUnschedule} disabled={isPending} className="w-full sm:w-auto">
        {label}
      </Button>
    );
  }

  return (
    <Card className="gap-0 py-0">
      <h3 className="border-b border-border px-[15px] py-3 text-[13.5px] font-semibold">Programmation</h3>
      <CardContent className="space-y-3 py-3.5">
        <p className="text-[13.5px]">
          Programmé pour le{" "}
          <span className="font-semibold">
            {scheduledAt ? formatInTimeZone(scheduledAt, timezone, "dd/MM/yyyy à HH:mm") : "—"}
          </span>
        </p>
        <TargetList targets={targets} scheduledAt={scheduledAt} timezone={timezone} />

        {postStatus === "SCHEDULED" &&
          (isEditingSchedule ? (
            <div className="space-y-3 rounded-md border border-border p-3">
              <div className="space-y-1.5">
                <Label htmlFor="reschedule-at" className="text-xs font-semibold">
                  Nouvelle date et heure ({timezone})
                </Label>
                <DateTimePicker
                  id="reschedule-at"
                  value={rescheduleValue}
                  onChange={setRescheduleValue}
                  timezone={timezone}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={handleReschedule} disabled={isPending || !rescheduleValue}>
                  {isPending ? "Reprogrammation…" : "Reprogrammer"}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setIsEditingSchedule(false)} disabled={isPending}>
                  Annuler
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={handleOpenReschedule} disabled={isPending}>
                Modifier l’horaire
              </Button>
              {unscheduleButton("Annuler la programmation")}
            </div>
          ))}

        {(postStatus === "FAILED" || postStatus === "PARTIALLY_PUBLISHED") && (
          <div className="space-y-2">
            {retry && (
              <RetryPost
                postId={postId}
                kind={retry}
                timezone={timezone}
                destinations={targets
                  .filter((t) => t.status === "FAILED" || isWaiting(t.status))
                  .map((t) => ({ platform: t.platform, account: t.accountLabel ?? null }))}
              />
            )}
            {unscheduleButton("Corriger (repasser en brouillon)")}
            {postStatus === "PARTIALLY_PUBLISHED" && (
              <p className="text-xs text-muted-foreground">Les cibles déjà publiées seront conservées.</p>
            )}
          </div>
        )}

        {postStatus === "PUBLISHED" && (
          <p className="text-[13.5px] text-muted-foreground">Publié — ce post n’est plus modifiable.</p>
        )}
      </CardContent>
    </Card>
  );
}
