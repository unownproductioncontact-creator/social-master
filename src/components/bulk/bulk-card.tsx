"use client";

import { useState } from "react";
import Link from "next/link";
import { FileVideo, ImageIcon, Copy, Check, X, ExternalLink } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";

/** État d'une carte vidéo dans le lot. Piloté par le parent (BulkComposer). */
export type BulkCardState = {
  /** Clé React stable (indépendante du mediaAssetId, réutilisé possible). */
  key: string;
  /**
   * Identifiant envoyé au serveur, gardé d'un essai à l'autre et au rechargement : une réponse perdue puis
   * un renvoi retrouvent le post déjà créé au lieu d'en programmer un second (Post.bulkKey).
   */
  bulkKey: string;
  mediaAssetId: string;
  name: string;
  url: string;
  thumbnailUrl: string | null;
  isVideo: boolean;
  caption: string;
  hashtagsText: string;
  platforms: { tiktok: boolean; instagram: boolean; youtube: boolean };
  /** Horaire de base (mode offset/simultané), chaîne datetime-local. */
  dateTime: string;
  /** Horaires par plateforme (mode custom uniquement), chaînes datetime-local. */
  tiktokTime: string;
  instagramTime: string;
  youtubeTime: string;
  /**
   * Vrai dès que l'utilisateur a édité un horaire de CETTE carte directement (saisie
   * manuelle). Protège la carte d'un écrasement silencieux quand « Heure de départ »
   * change ensuite (P2-6b) — remis à `false` par « Espacer les vidéos », qui écrase tout de toute
   * façon.
   */
  timeTouched: boolean;
  /** Résultat de programmation ; `idle` tant que le lot n'a pas été soumis. */
  result: BulkCardResult;
};

export type BulkCardResult =
  | { status: "idle" }
  /** `earlier` : programmée par un envoi précédent, telle que la carte était à ce moment-là. */
  | { status: "scheduled"; postId: string; earlier?: boolean }
  | { status: "failed"; message: string };

export type TimingUiMode = "offset" | "simultaneous" | "custom";

/** Réseaux de la publication en masse, chacun sur son compte principal (§44). */
export type BulkNetwork = "tiktok" | "instagram" | "youtube";
/** Compte utilisé sur chaque réseau (nom + connexion à refaire éventuelle) ; absent = non connecté. */
export type BulkAccounts = Partial<Record<BulkNetwork, { name: string; warning: string | null }>>;

const NETWORK_LABELS: Record<BulkNetwork, string> = {
  tiktok: "TikTok",
  instagram: "Instagram",
  youtube: "YouTube (Short)",
};

export function BulkCard({
  card,
  index,
  timingMode,
  accounts,
  disabled,
  timezone,
  onChange,
  onRemove,
}: {
  card: BulkCardState;
  index: number;
  timingMode: TimingUiMode;
  accounts: BulkAccounts;
  disabled: boolean;
  /** Fuseau de l'utilisateur (User.timezone, replié sur Europe/Paris) — jamais celui du navigateur/runtime. */
  timezone: string;
  onChange: (patch: Partial<BulkCardState>) => void;
  onRemove: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const isScheduled = card.result.status === "scheduled";
  const isFailed = card.result.status === "failed";
  // Une carte déjà programmée devient non éditable (voir spec §5).
  const locked = disabled || isScheduled;

  const fullCaption = buildFullCaption(card.caption, card.hashtagsText);

  async function handleCopyCaption() {
    try {
      await navigator.clipboard.writeText(fullCaption);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Card
      className={cn(
        "overflow-visible",
        isScheduled && "ring-2 ring-primary/40",
        isFailed && "ring-2 ring-destructive/40"
      )}
    >
      <CardContent className="space-y-4">
        {/* En-tête carte : miniature + nom (toujours visibles pour ne jamais confondre deux vidéos) */}
        <div className="flex items-start gap-3">
          <div className="relative flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted">
            {card.thumbnailUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={card.thumbnailUrl} alt="" className="size-full object-cover" />
            ) : card.isVideo ? (
              <FileVideo className="size-6 text-muted-foreground" />
            ) : card.url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={card.url} alt="" className="size-full object-cover" />
            ) : (
              <ImageIcon className="size-6 text-muted-foreground" />
            )}
            <span className="absolute left-0 top-0 flex size-5 items-center justify-center rounded-br-md bg-foreground text-[10px] font-semibold text-background">
              {index + 1}
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13.5px] font-semibold" title={card.name}>
              {card.name}
            </p>
            <p className="text-[11.5px] text-muted-foreground">
              {card.isVideo ? "Vidéo" : "Image"}
            </p>
            {isScheduled && (
              <StatusBadge tone="scheduled" className="mt-1 gap-1">
                <Check className="size-3" /> Programmé
              </StatusBadge>
            )}
            {isFailed && (
              <StatusBadge tone="err" className="mt-1">
                Échec
              </StatusBadge>
            )}
          </div>
          {!locked && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`Retirer ${card.name}`}
              onClick={onRemove}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>

        {isScheduled ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/50 px-3 py-2 text-[13.5px]">
            <span className="text-muted-foreground">
              {card.result.status === "scheduled" && card.result.earlier
                ? "Déjà programmée par votre envoi précédent, pas en double. Si vous avez changé la légende ou l’heure depuis, modifiez le post."
                : "Cette vidéo est programmée."}
            </span>
            <Link
              href={`/composer/${card.result.status === "scheduled" ? card.result.postId : ""}`}
              className="inline-flex items-center gap-1 font-semibold text-primary underline-offset-4 hover:underline"
            >
              Voir le post <ExternalLink className="size-3.5" />
            </Link>
          </div>
        ) : (
          <>
            {isFailed && (
              <div className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {card.result.status === "failed" ? card.result.message : ""}
              </div>
            )}

            {/* Légende + bouton Copier (utile en mode brouillon TikTok) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor={`caption-${card.key}`} className="text-xs font-semibold">
                  Légende
                </Label>
                <div className="flex items-center gap-2">
                  <span className="text-[11.5px] text-muted-foreground">{card.caption.length}/2200</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={handleCopyCaption}
                    aria-label="Copier la légende"
                  >
                    {copied ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
                    {copied ? "Copié" : "Copier"}
                  </Button>
                </div>
              </div>
              <Textarea
                id={`caption-${card.key}`}
                value={card.caption}
                disabled={locked}
                rows={3}
                placeholder="Écrivez votre légende…"
                onChange={(e) => onChange({ caption: e.target.value.slice(0, 2200) })}
              />
            </div>

            {/* Hashtags */}
            <div className="space-y-1.5">
              <Label htmlFor={`hashtags-${card.key}`} className="text-xs font-semibold">
                Hashtags
              </Label>
              <Input
                id={`hashtags-${card.key}`}
                value={card.hashtagsText}
                disabled={locked}
                placeholder="pokemon tcg boosters"
                onChange={(e) => onChange({ hashtagsText: e.target.value })}
              />
            </div>

            {/* Horaires : 1 champ (offset/simultané) ou 3 champs par plateforme (custom) */}
            {timingMode === "custom" ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor={`tiktok-time-${card.key}`} className="text-xs font-semibold">
                    Heure TikTok
                  </Label>
                  <DateTimePicker
                    id={`tiktok-time-${card.key}`}
                    value={card.tiktokTime}
                    disabled={locked || !card.platforms.tiktok}
                    onChange={(v) => onChange({ tiktokTime: v, timeTouched: true })}
                    timezone={timezone}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`instagram-time-${card.key}`} className="text-xs font-semibold">
                    Heure Instagram
                  </Label>
                  <DateTimePicker
                    id={`instagram-time-${card.key}`}
                    value={card.instagramTime}
                    disabled={locked || !card.platforms.instagram}
                    onChange={(v) => onChange({ instagramTime: v, timeTouched: true })}
                    timezone={timezone}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`youtube-time-${card.key}`} className="text-xs font-semibold">
                    Heure YouTube
                  </Label>
                  <DateTimePicker
                    id={`youtube-time-${card.key}`}
                    value={card.youtubeTime}
                    disabled={locked || !card.platforms.youtube}
                    onChange={(v) => onChange({ youtubeTime: v, timeTouched: true })}
                    timezone={timezone}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor={`date-${card.key}`} className="text-xs font-semibold">
                  Date et heure de publication
                </Label>
                <DateTimePicker
                  id={`date-${card.key}`}
                  value={card.dateTime}
                  disabled={locked}
                  onChange={(v) => onChange({ dateTime: v, timeTouched: true })}
                  timezone={timezone}
                />
                {timingMode === "offset" && card.platforms.tiktok && card.platforms.instagram && (
                  <p className="text-[11.5px] text-muted-foreground">
                    {`TikTok à cette heure, Instagram 5 min après${card.platforms.youtube ? ", YouTube 10 min après" : ""}.`}
                  </p>
                )}
              </div>
            )}

            {/* Plateformes (cochées par défaut si connectées, décochables indépendamment) */}
            <div className="space-y-2">
              <Label className="text-xs font-semibold">Plateformes</Label>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4">
                {(["tiktok", "instagram", "youtube"] as const).map((network) => {
                  const account = accounts[network];
                  // Un Short est une vidéo : jamais proposé sur une image.
                  const needsVideo = network === "youtube" && !card.isVideo;
                  return (
                    <div key={network} className="flex items-center gap-2">
                      <Checkbox
                        id={`${network}-${card.key}`}
                        checked={card.platforms[network]}
                        // Compte déconnecté depuis la saisie (lot repris du navigateur) : la case doit pouvoir
                        // être décochée, sinon la carte échoue à chaque envoi.
                        disabled={locked || needsVideo || (!account && !card.platforms[network])}
                        onCheckedChange={(checked) =>
                          onChange({ platforms: { ...card.platforms, [network]: checked === true } })
                        }
                      />
                      <Label htmlFor={`${network}-${card.key}`} className="flex-wrap gap-1.5 text-[13.5px] font-normal">
                        {NETWORK_LABELS[network]}
                        <span className="text-muted-foreground">
                          {!account ? "(non connecté)" : needsVideo ? "(vidéo requise)" : account.name}
                        </span>
                        {account?.warning && (
                          <span className="text-[11.5px] font-semibold text-amber-700 dark:text-amber-400">
                            à reconnecter
                          </span>
                        )}
                      </Label>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Combine légende + hashtags (préfixés « # ») pour le presse-papiers (comme le composer mono-post). */
export function buildFullCaption(caption: string, hashtagsText: string): string {
  const tags = hashtagsText.trim()
    ? hashtagsText
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((h) => (h.startsWith("#") ? h : `#${h}`))
        .join(" ")
    : "";
  return [caption.trim(), tags].filter(Boolean).join("\n\n");
}
