"use client";

import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, FileVideo, TriangleAlert } from "lucide-react";
import { formatInTimeZone } from "date-fns-tz";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { savePostDraft, scheduleExistingPost, publishPostNowAction } from "@/lib/actions/posts";
import { PublishNowButton } from "@/components/composer/publish-now-button";
import { AccountWarningNote } from "@/components/composer/account-warning-note";
import {
  computeInstagramContentType,
  computeTikTokContentType,
  computeYouTubeContentType,
  computeFacebookContentType,
  FACEBOOK_CONTENT_TYPE_LABELS,
  youtubeTitleFallback,
  resolveYouTubeTitle,
  YOUTUBE_TITLE_MAX_LENGTH,
} from "@/lib/content-type";
import { checkYouTubeShortCompatibility } from "@/lib/media-validation";
import {
  IG_COLLABORATORS_MAX,
  parseInstagramCollaborators,
  validateInstagramCollaborators,
} from "@/lib/instagram-collaborators";
import { INSTAGRAM_TRIAL_COLLABORATORS_ERROR, type InstagramTrialStrategy } from "@/lib/instagram-trial";
import { TIKTOK_DRAFT_TIMING_LABELS, TIKTOK_DRAFT_TIMINGS, type TikTokDraftTiming } from "@/lib/tiktok-options";
import { ACCOUNT_PLATFORMS, platformName, type AccountPlatform } from "@/lib/social-accounts";
import type { ChannelAccount, ChannelGroup } from "@/lib/account-view";
import {
  initialDestinations,
  nextMediaSelection,
  saveThenRun,
  toggleDestination,
  type Destinations,
} from "@/lib/composer-ui";
import { noAnswerMessage } from "@/lib/action-error";
import { getLastUsed, rememberHashtags, rememberScheduleHour, truncatePreview } from "@/lib/last-used";

type MediaOption = {
  id: string;
  url: string;
  mimeType: string;
  isVideo: boolean;
  /** Miniature réelle (thumbnailKey d'une vidéo) — null pour une image (on affiche l'image elle-même). */
  thumbnailUrl?: string | null;
  /** Nom de fichier lisible reconstitué depuis la clé de stockage. */
  name?: string;
  /** Métadonnées média (depuis la DB) — servent aux avertissements de compatibilité YouTube Short. */
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
};

/** Réel d'essai (§34) : « OFF » = Reel classique, sinon la stratégie Meta de partage aux abonnés. */
const TIKTOK_TIMING_OPTIONS = TIKTOK_DRAFT_TIMINGS.map((value) => ({ value, label: TIKTOK_DRAFT_TIMING_LABELS[value] }));

const IG_TRIAL_OPTIONS = [
  { value: "OFF", label: "Non, Reel classique" },
  { value: "MANUAL", label: "Oui, je le partage à mes abonnés depuis Instagram" },
  { value: "SS_PERFORMANCE", label: "Oui, partagé à mes abonnés s’il marche bien" },
];

const IG_CONTENT_TYPE_LABELS: Record<string, string> = {
  REEL: "Reel",
  IMAGE: "Image",
  STORY: "Story",
  CAROUSEL: "Carrousel",
};

const DATETIME_LOCAL_FORMAT = "yyyy-MM-dd'T'HH:mm";

/** Datetime-local (heure LOCALE du fuseau utilisateur) pour DEMAIN à `hour`:00. Pur calendaire. */
function tomorrowLocalAt(hour: number, timezone: string): string {
  const today = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd");
  const [year, month, day] = today.split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return `${dt.toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:00`;
}

/** Datetime-local (heure LOCALE du fuseau utilisateur) pour maintenant + 1 h. */
function inOneHourLocal(timezone: string): string {
  return formatInTimeZone(new Date(Date.now() + 3_600_000), timezone, DATETIME_LOCAL_FORMAT);
}

export function PostComposerForm({
  mediaOptions,
  channels,
  timezone,
  initialPost,
  initialScheduleLocal,
  lockedAccounts = [],
}: {
  mediaOptions: MediaOption[];
  /** Comptes connectés, regroupés par chaîne (§44) : une case par compte, jamais un réseau sans nom. */
  channels: ChannelGroup[];
  /** Fuseau de l'utilisateur (UTC en base, saisie interprétée dans ce fuseau). */
  timezone: string;
  /**
   * Valeurs initiales. `id` présent = modification d'un brouillon existant. `id` absent = nouveau
   * brouillon éventuellement pré-rempli (duplication, ?media).
   */
  initialPost?: {
    id?: string;
    caption?: string;
    hashtags?: string[];
    mediaAssetIds?: string[];
    /** Compte de chaque réseau ciblé (§44) ; absent = nouveau post (voir initialDestinations). */
    destinations?: Destinations;
    targetInstagramStory?: boolean;
    /** Moment du dépôt du brouillon TikTok (PostTarget.platformOptions.draftTiming, §41). */
    tiktokDraftTiming?: TikTokDraftTiming;
    /** Titre YouTube explicite déjà saisi (PostTarget.platformOptions.title) — vide sinon. */
    youtubeTitle?: string;
    instagramCoverTimeMs?: number | null;
    /** Pseudos Instagram invités en collaboration (PostTarget.platformOptions.collaborators). */
    instagramCollaborators?: string[];
    /** Réel d'essai (PostTarget.platformOptions.trial) — null/absent = Reel classique. */
    instagramTrial?: InstagramTrialStrategy | null;
  };
  /** Valeur par défaut du champ de programmation (datetime-local, heure locale). Nouveau post seulement. */
  initialScheduleLocal?: string;
  /** Comptes qui ont déjà reçu ce post (publié, en cours d'envoi, programmé chez YouTube) : case verrouillée. */
  lockedAccounts?: { accountId: string; status: string }[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const isEditingExisting = Boolean(initialPost?.id);
  // Un nouveau post enregistré garde son identifiant : un 2e clic complète ce brouillon, sans en créer un autre.
  const postIdRef = useRef(initialPost?.id);

  const [caption, setCaption] = useState(initialPost?.caption ?? "");
  const [hashtagsText, setHashtagsText] = useState((initialPost?.hashtags ?? []).join(" "));
  // Dernier média ajouté proposé d'office pour un NOUVEAU post seulement : un brouillon dont le média a
  // été supprimé ne doit pas en recevoir un autre sans que cela se voie.
  const [mediaAssetIds, setMediaAssetIds] = useState<string[]>(
    initialPost?.mediaAssetIds ?? (mediaOptions[0] ? [mediaOptions[0].id] : [])
  );
  const [severalMedia, setSeveralMedia] = useState((initialPost?.mediaAssetIds?.length ?? 0) > 1);
  const [destinations, setDestinations] = useState<Destinations>(() =>
    initialDestinations(channels, initialPost?.destinations)
  );
  const targetInstagram = Boolean(destinations.INSTAGRAM);
  const [targetInstagramStory, setTargetInstagramStory] = useState(initialPost?.targetInstagramStory ?? false);
  const [tiktokDraftTiming, setTiktokDraftTiming] = useState<TikTokDraftTiming>(initialPost?.tiktokDraftTiming ?? "scheduled");
  const [youtubeTitle, setYoutubeTitle] = useState(initialPost?.youtubeTitle ?? "");
  const [coverTimeMs, setCoverTimeMs] = useState<number | null>(initialPost?.instagramCoverTimeMs ?? null);
  const [collaboratorsText, setCollaboratorsText] = useState(
    (initialPost?.instagramCollaborators ?? []).map((u) => `@${u}`).join(", ")
  );
  const [trialChoice, setTrialChoice] = useState<string>(initialPost?.instagramTrial ?? "OFF");
  const [dateTime, setDateTime] = useState(initialScheduleLocal ?? "");
  // Vrai dès que l'utilisateur modifie lui-même le champ de programmation (saisie ou raccourci) — sert
  // à protéger sa saisie contre le pré-remplissage mémoire ci-dessous (voir l'effet de montage).
  const dateTimeTouchedRef = useRef(false);

  /** Mémoire de saisie (P2-5b) : derniers hashtags mémorisés, lus seulement après montage (voir effet ci-dessous). */
  const [lastUsedHashtags, setLastUsedHashtags] = useState<string | null>(null);

  const selectedMedia = useMemo(
    () => mediaAssetIds.map((id) => mediaOptions.find((m) => m.id === id)).filter((m): m is MediaOption => Boolean(m)),
    [mediaOptions, mediaAssetIds]
  );
  const mediaMeta = selectedMedia.map((m) => ({ isVideo: m.isVideo }));

  const igContentType =
    selectedMedia.length > 0
      ? computeInstagramContentType(selectedMedia.length, mediaMeta[0].isVideo, targetInstagramStory)
      : null;
  const tiktokContentType = mediaMeta.length > 0 ? computeTikTokContentType(mediaMeta) : null;
  const youtubeContentType = mediaMeta.length > 0 ? computeYouTubeContentType(mediaMeta) : null;
  // Page Facebook (§40) : Reel si vidéo verticale de 3 à 90 s, sinon vidéo ; photo ou plusieurs photos.
  const facebookContentType =
    selectedMedia.length > 0
      ? computeFacebookContentType(
          selectedMedia.map((m) => ({ isVideo: m.isVideo, width: m.width, height: m.height, durationSec: m.durationSec }))
        )
      : null;

  // Valeurs effectives des cases (P1-2) : un réseau ne peut pas rester coché sur une combinaison de médias
  // qu'il refuse (sinon l'enregistrement échouerait). Un compte déjà servi n'est jamais renvoyé au serveur.
  const mediaAccepted: Record<AccountPlatform, boolean> = {
    INSTAGRAM: true,
    TIKTOK: tiktokContentType !== null,
    YOUTUBE: youtubeContentType !== null, // Short : exactement 1 vidéo
    FACEBOOK: facebookContentType !== null,
  };
  const isTargeted = (platform: AccountPlatform) => Boolean(destinations[platform]) && mediaAccepted[platform];
  const tiktokChecked = isTargeted("TIKTOK");
  const youtubeChecked = isTargeted("YOUTUBE");
  const accounts = channels.flatMap((c) => c.accounts);
  /** Ce qui partira vraiment : réseaux cochés, avec leur compte. */
  const outgoing = ACCOUNT_PLATFORMS.filter(isTargeted).map((platform) => ({
    platform,
    account: accounts.find((a) => a.id === destinations[platform])?.name ?? null,
  }));
  // Collaborateurs Instagram (§28) : Post/Reel/Carrousel seulement (pas de Story), tant que pas publié.
  const igCollaboratorsVisible = targetInstagram && igContentType !== null && igContentType !== "STORY";
  const parsedCollaborators = useMemo(() => parseInstagramCollaborators(collaboratorsText), [collaboratorsText]);
  const collaboratorsError = igCollaboratorsVisible ? validateInstagramCollaborators(parsedCollaborators) : null;
  // Réel d'essai (§34) : Reel uniquement, tant que pas publié ; jamais avec des collaborateurs.
  const igTrialVisible = targetInstagram && igContentType === "REEL";
  const igTrial: InstagramTrialStrategy | null =
    igTrialVisible && (trialChoice === "MANUAL" || trialChoice === "SS_PERFORMANCE") ? trialChoice : null;
  const trialError =
    igTrial && igCollaboratorsVisible && parsedCollaborators.length > 0 ? INSTAGRAM_TRIAL_COLLABORATORS_ERROR : null;

  // Avertissements média YouTube (non bloquants) : > 3 min ou horizontal → « pas classé Short ». Calculés
  // seulement quand la case est cochée et qu'un unique média vidéo est sélectionné (sinon rien à dire).
  const youtubeMedia = youtubeChecked && selectedMedia.length === 1 && selectedMedia[0].isVideo ? selectedMedia[0] : null;
  const youtubeMediaWarnings = youtubeMedia
    ? checkYouTubeShortCompatibility({
        mimeType: youtubeMedia.mimeType,
        sizeBytes: youtubeMedia.sizeBytes ?? 0,
        durationSec: youtubeMedia.durationSec ?? null,
        width: youtubeMedia.width ?? null,
        height: youtubeMedia.height ?? null,
      }).filter((issue) => issue.level === "warning")
    : [];

  /** Change l'horaire ET marque le champ comme touché — passe par ici pour toute modif (saisie ou raccourci). */
  function updateDateTime(value: string) {
    dateTimeTouchedRef.current = true;
    setDateTime(value);
  }

  // Mémoire de saisie (P2-5b) : lue seulement APRÈS montage — localStorage n'existe pas côté serveur, le
  // lire pendant le rendu initial casserait l'hydratation (voir l'avertissement en tête de last-used.ts
  // et CLAUDE.md §12). Déps stables (primitives) pour une exécution effectivement unique par montage.
  useEffect(() => {
    const stored = getLastUsed();
    if (!stored) return;
    if (stored.hashtags) setLastUsedHashtags(stored.hashtags);
    // Horaire mémorisé : uniquement pour un NOUVEAU post (`initialScheduleLocal` n'est jamais fourni en
    // modification : la date reste vide, à choisir), et seulement si l'utilisateur n'a pas déjà touché le
    // champ entre le montage et l'exécution de cet effet. Remplace UNIQUEMENT l'heure du défaut serveur
    // (demain 18:00, ou {?date}T18:00 — voir composer/page.tsx), en conservant la date déjà calculée.
    if (!isEditingExisting && stored.scheduleHour && !dateTimeTouchedRef.current) {
      const datePart = (initialScheduleLocal ?? "").slice(0, 10);
      if (datePart) setDateTime(`${datePart}T${stored.scheduleHour}`);
    }
  }, [isEditingExisting, initialScheduleLocal]);

  function toggleMedia(id: string) {
    setMediaAssetIds((prev) => nextMediaSelection(prev, id, severalMedia));
  }

  /** Quitter « plusieurs médias » ne garde que le premier : jamais de média choisi sans que cela se voie. */
  function handleSeveralMedia(several: boolean) {
    setSeveralMedia(several);
    if (!several) setMediaAssetIds((prev) => prev.slice(0, 1));
  }

  const payload = {
    caption,
    hashtags: hashtagsText
      .split(/[\s,]+/)
      .map((h) => h.trim().replace(/^#/, ""))
      .filter(Boolean),
    mediaAssetIds,
    targetInstagram: isTargeted("INSTAGRAM"),
    targetInstagramStory,
    targetTiktok: tiktokChecked,
    tiktokDraftTiming: tiktokChecked ? tiktokDraftTiming : undefined,
    targetYoutube: youtubeChecked,
    targetFacebook: isTargeted("FACEBOOK"),
    // Titre envoyé UNIQUEMENT s'il est saisi (trim) et pertinent (case cochée/actionnable) : sinon le
    // worker reconstruit le repli (1re ligne de légende via youtubeTitleFallback), jamais stocké vide.
    youtubeTitle: youtubeChecked && youtubeTitle.trim() ? youtubeTitle.trim() : undefined,
    instagramCoverTimeMs: igContentType === "REEL" ? coverTimeMs : null,
    instagramCollaborators: igCollaboratorsVisible ? parsedCollaborators : undefined,
    instagramTrial: igTrial,
    // Compte de chaque réseau coché (§44), toujours explicite.
    accountIds: Object.fromEntries(
      ACCOUNT_PLATFORMS.filter(isTargeted).map((platform) => [platform, destinations[platform]])
    ),
  };
  // Dernière version enregistrée, comparée à l'écran : dit s'il reste des modifications à enregistrer.
  // Les comptes verrouillés en font partie : une vidéo annulée chez YouTube pendant que l'écran est ouvert
  // redevient « à publier » en base alors que sa case est décochée ici ; il faut donc enregistrer d'abord.
  const currentVersion = JSON.stringify([payload, lockedAccounts.map((l) => l.accountId)]);
  const [savedVersion, setSavedVersion] = useState(currentVersion);
  const isModified = currentVersion !== savedVersion;

  /**
   * Enregistre ce qui est à l'écran, puis programme (« schedule ») ou publie (« now ») — nouveau post comme
   * brouillon existant (saveThenRun). Si l'envoi échoue APRÈS un enregistrement réussi, le brouillon
   * existe déjà : on va sur sa page, où tout peut être repris.
   */
  function submit(mode: "schedule" | "draft" | "now") {
    if (collaboratorsError || trialError) {
      toast.error(collaboratorsError ?? trialError);
      return;
    }

    startTransition(async () => {
      try {
        const result = await saveThenRun({
          postId: postIdRef.current,
          modified: mode === "draft" || isModified,
          save: async () => {
            const saved = await savePostDraft({ postId: postIdRef.current, ...payload });
            if (saved.postId) {
              postIdRef.current = saved.postId;
              setSavedVersion(currentVersion);
            }
            return saved;
          },
          run:
            mode === "schedule"
              ? (postId) => scheduleExistingPost({ postId, scheduledAtLocal: dateTime, timezone })
              : mode === "now"
                ? (postId) => publishPostNowAction({ postId, timezone })
                : undefined,
        });
        if (result.step === "save") {
          toast.error(result.error);
          return;
        }

        // Mémoire de saisie (P2-5b) : hashtags et heure saisis, une fois le brouillon enregistré
        // (valeurs vides ou invalides ignorées, voir last-used.ts).
        rememberHashtags(hashtagsText);
        rememberScheduleHour(dateTime.split("T")[1] ?? "");

        if (result.step === "run") {
          toast.error(
            `${mode === "now" ? "La publication" : "La programmation"} a échoué : ${result.error} Votre brouillon est enregistré.`
          );
        } else if (mode === "draft") {
          // Rien de coché sur un post déjà publié en partie : le serveur retire ce qui restait et ne touche
          // pas à ce qui est en ligne (saveDraftForUser). « Brouillon enregistré » serait faux.
          toast.success(
            outgoing.length === 0
              ? "Plus rien à publier : ce qui restait est retiré. Ce qui est déjà en ligne ne change pas."
              : "Brouillon enregistré."
          );
        } else if (mode === "now") {
          toast.success("Publication lancée — elle part maintenant.");
        } else {
          toast.success("Post programmé.");
        }
        router.push(`/composer/${result.postId}`);
        router.refresh();
      } catch (err) {
        toast.error(noAnswerMessage(err));
      }
    });
  }

  const fullCaption = [caption, hashtagsText.trim() ? hashtagsText.trim().split(/\s+/).map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ") : ""]
    .filter(Boolean)
    .join("\n\n");

  // Puce « Réutiliser les derniers hashtags » (P2-5b) : seulement si le champ était vide au montage
  // (jamais sur un post dupliqué/édité qui a déjà ses hashtags) ET s'il est ENCORE vide (se cache dès
  // que l'utilisateur tape ou clique la puce) ET qu'une mémoire existe.
  const hashtagsEmptyAtMount = !initialPost?.hashtags?.length;
  const showReuseHashtagsChip = hashtagsEmptyAtMount && hashtagsText.trim() === "" && Boolean(lastUsedHashtags);

  /** Précision affichée à côté du compte : type de publication, ou raison pour laquelle il est indisponible. */
  const accountHint: Record<AccountPlatform, ReactNode> = {
    INSTAGRAM: igContentType && (
      <Badge variant="outline" className="text-xs">
        {IG_CONTENT_TYPE_LABELS[igContentType]}
      </Badge>
    ),
    TIKTOK:
      selectedMedia.length === 0
        ? null
        : tiktokContentType === null
          ? "1 vidéo seule, ou uniquement des photos"
          : tiktokContentType === "TIKTOK_VIDEO"
            ? "en brouillon, à finaliser dans l’app TikTok"
            : "post photo, en brouillon",
    YOUTUBE:
      selectedMedia.length > 0 && youtubeContentType === null ? (
        "une seule vidéo"
      ) : (
        <Badge variant="outline" className="text-xs">
          Short
        </Badge>
      ),
    FACEBOOK: facebookContentType ? (
      <Badge variant="outline" className="text-xs">
        {FACEBOOK_CONTENT_TYPE_LABELS[facebookContentType]}
      </Badge>
    ) : selectedMedia.length > 0 ? (
      "une vidéo seule, ou de 1 à 10 photos"
    ) : null,
  };

  /** Une case par COMPTE : réseau et nom du compte toujours lisibles ensemble. */
  function accountRow(account: ChannelAccount) {
    const { platform } = account;
    const lockedStatus = lockedAccounts.find((l) => l.accountId === account.id)?.status;
    const served = lockedStatus !== undefined;
    const checked = served || (isTargeted(platform) && destinations[platform] === account.id);
    return (
      <div key={account.id} className="space-y-1.5">
        <div className="flex items-start gap-2">
          <Checkbox
            id={`target-${account.id}`}
            className="mt-0.5"
            checked={checked}
            disabled={served || !mediaAccepted[platform]}
            onCheckedChange={(value) => setDestinations((prev) => toggleDestination(prev, account, value === true))}
          />
          <Label
            htmlFor={`target-${account.id}`}
            className="min-w-0 flex-wrap gap-x-1.5 gap-y-1 text-[13.5px] leading-snug font-normal"
          >
            <span className="font-medium">{platformName(platform)}</span>
            <span className="break-all">{account.name}</span>
            {!served && <span className="text-[12px] text-muted-foreground">{accountHint[platform]}</span>}
          </Label>
        </div>
        {account.warning && !served && <AccountWarningNote message={account.warning} className="ml-6" />}
        {served && (
          <p className="ml-6 text-[11.5px] text-muted-foreground">
            {lockedStatus === "PROCESSING"
              ? `Envoi en cours vers ${platformName(platform)}.`
              : lockedStatus === "PLATFORM_SCHEDULED"
                ? "Déjà programmé chez YouTube, qui le publiera à l’heure prévue."
                : platform === "TIKTOK"
                  ? "Déjà envoyé en brouillon TikTok."
                  : `Déjà publié sur ${platformName(platform)} — ne sera pas republié.`}
          </p>
        )}
        {checked && platform === "INSTAGRAM" && !served && selectedMedia.length === 1 && (
          <div className="ml-6 flex items-center gap-2">
            <Checkbox
              id="target-instagram-story"
              checked={targetInstagramStory}
              onCheckedChange={(value) => setTargetInstagramStory(value === true)}
            />
            <Label htmlFor="target-instagram-story" className="text-[13.5px] font-normal text-muted-foreground">
              Publier en Story plutôt qu&rsquo;en {mediaMeta[0]?.isVideo ? "Reel" : "post"}
            </Label>
          </div>
        )}
        {checked && platform === "TIKTOK" && !served && (
          <div className="ml-6 flex flex-wrap items-center gap-2">
            <Label htmlFor="tiktok-draft-timing" className="text-[12.5px] font-normal text-muted-foreground">
              Brouillon déposé :
            </Label>
            <Select
              items={TIKTOK_TIMING_OPTIONS}
              value={tiktokDraftTiming}
              onValueChange={(v) => setTiktokDraftTiming(v as TikTokDraftTiming)}
            >
              <SelectTrigger id="tiktok-draft-timing" size="sm" className="w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TIKTOK_TIMING_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-semibold">
              Média {selectedMedia.length > 1 && `(${selectedMedia.length} sélectionnés, carrousel)`}
            </Label>
            {mediaOptions.length > 1 && (
              <div className="flex items-center gap-2">
                <Checkbox
                  id="several-media"
                  checked={severalMedia}
                  onCheckedChange={(checked) => handleSeveralMedia(checked === true)}
                />
                <Label htmlFor="several-media" className="text-[12.5px] font-normal text-muted-foreground">
                  Plusieurs médias (carrousel)
                </Label>
              </div>
            )}
          </div>
          {mediaOptions.length === 0 ? (
            <div className="space-y-2.5 rounded-lg border border-dashed border-border px-3 py-4">
              <p className="text-[13.5px] text-muted-foreground">
                Aucun média disponible. Importez une vidéo ou une image dans la Médiathèque.
              </p>
              <Link href="/library" className={buttonVariants({ variant: "outline", size: "sm" })}>
                Ouvrir la médiathèque
              </Link>
            </div>
          ) : (
            // Hauteur limitée : sur un téléphone, une longue médiathèque repoussait la légende très loin.
            <div className="grid max-h-[26rem] grid-cols-3 gap-2 overflow-y-auto md:grid-cols-4 lg:grid-cols-6">
              {mediaOptions.map((media) => {
                const position = mediaAssetIds.indexOf(media.id);
                const isSelected = position !== -1;
                return (
                  <div key={media.id} className="space-y-1">
                    <button
                      type="button"
                      onClick={() => toggleMedia(media.id)}
                      aria-pressed={isSelected}
                      title={media.name}
                      className={`relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-lg border-2 bg-muted ${
                        isSelected ? "border-foreground" : "border-transparent"
                      }`}
                    >
                      {media.thumbnailUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={media.thumbnailUrl} alt="" className="size-full object-cover" />
                      ) : media.isVideo ? (
                        <FileVideo className="size-6 text-muted-foreground" />
                      ) : (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={media.url} alt="" className="size-full object-cover" />
                      )}
                      {media.isVideo && media.thumbnailUrl && (
                        <span className="absolute bottom-1 left-1 flex size-4 items-center justify-center rounded bg-foreground/60 text-background">
                          <FileVideo className="size-2.5" />
                        </span>
                      )}
                      {isSelected && (
                        <span className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full bg-foreground text-[10px] text-background">
                          {severalMedia ? position + 1 : <Check className="size-3" />}
                        </span>
                      )}
                    </button>
                    {media.name && (
                      <p className="truncate text-[11px] text-muted-foreground" title={media.name}>
                        {media.name}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {youtubeMediaWarnings.length > 0 && (
            <ul className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
              {youtubeMediaWarnings.map((issue, i) => (
                <li
                  key={i}
                  className="flex items-start gap-1.5 text-[12px] leading-snug text-amber-700 dark:text-amber-400"
                >
                  <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
                  <span>{issue.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="caption" className="text-xs font-semibold">
              Légende
            </Label>
            <span className="text-[11.5px] text-muted-foreground">{caption.length}/2200</span>
          </div>
          <Textarea
            id="caption"
            value={caption}
            onChange={(e) => setCaption(e.target.value.slice(0, 2200))}
            rows={6}
            placeholder="Écrivez votre légende…"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="hashtags" className="text-xs font-semibold">
              Hashtags
            </Label>
            {showReuseHashtagsChip && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                title={truncatePreview(lastUsedHashtags!)}
                onClick={() => setHashtagsText(lastUsedHashtags!)}
              >
                Réutiliser les derniers hashtags
              </Button>
            )}
          </div>
          <Input
            id="hashtags"
            value={hashtagsText}
            onChange={(e) => setHashtagsText(e.target.value)}
            placeholder="pokemon tcg boosters"
          />
        </div>

        <div className="space-y-3">
          <Label className="text-xs font-semibold">Où publier</Label>
          {accounts.length === 0 && (
            <p className="text-[12.5px] text-muted-foreground">
              Aucun compte connecté.{" "}
              <Link href="/connections" className="font-semibold underline underline-offset-2">
                Connecter un compte
              </Link>
            </p>
          )}
          {channels.map((channel) => (
            <div
              key={channel.title}
              className={channels.length > 1 ? "space-y-2.5 rounded-lg border border-border p-3" : "space-y-2.5"}
            >
              {channels.length > 1 && <p className="text-[12.5px] font-semibold">{channel.title}</p>}
              {channel.accounts.map(accountRow)}
            </div>
          ))}
          {channels.length > 1 && (
            <p className="text-[11.5px] text-muted-foreground">
              Un seul compte par réseau dans un même post : cocher un autre compte remplace le premier.
            </p>
          )}
        </div>

        {targetInstagram && igContentType === "REEL" && selectedMedia[0]?.isVideo && (
          <CoverFramePicker
            key={selectedMedia[0].id}
            videoUrl={selectedMedia[0].url}
            valueMs={coverTimeMs}
            onChange={setCoverTimeMs}
          />
        )}

        {igTrialVisible && (
          <div className="space-y-1.5 rounded-lg border border-border p-3">
            <Label htmlFor="ig-trial" className="text-xs font-semibold">
              Réel d’essai
            </Label>
            <Select items={IG_TRIAL_OPTIONS} value={trialChoice} onValueChange={(v) => setTrialChoice(v as string)}>
              <SelectTrigger id="ig-trial" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IG_TRIAL_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {trialError ? (
              <p className="text-[11.5px] text-destructive">{trialError}</p>
            ) : (
              <p className="text-[11.5px] text-muted-foreground">
                Un réel d’essai est d’abord montré uniquement aux personnes qui ne vous suivent pas.
              </p>
            )}
          </div>
        )}

        {igCollaboratorsVisible && (
          <div className="space-y-1.5 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <Label htmlFor="ig-collaborators" className="text-xs font-semibold">
                Collaborateurs Instagram
              </Label>
              <span className="text-[11.5px] text-muted-foreground">
                {parsedCollaborators.length}/{IG_COLLABORATORS_MAX}
              </span>
            </div>
            <Input
              id="ig-collaborators"
              value={collaboratorsText}
              onChange={(e) => setCollaboratorsText(e.target.value)}
              placeholder="@pseudo1, @pseudo2"
              aria-invalid={collaboratorsError ? true : undefined}
            />
            {collaboratorsError ? (
              <p className="text-[11.5px] text-destructive">{collaboratorsError}</p>
            ) : (
              <p className="text-[11.5px] text-muted-foreground">
                Facultatif. Chaque compte reçoit une invitation dans Instagram ; une fois acceptée, le post
                apparaît aussi sur son profil.
              </p>
            )}
          </div>
        )}

        {youtubeChecked && (
          <div className="space-y-1.5 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <Label htmlFor="youtube-title" className="text-xs font-semibold">
                Titre YouTube
              </Label>
              <span className="text-[11.5px] text-muted-foreground">
                {youtubeTitle.length}/{YOUTUBE_TITLE_MAX_LENGTH}
              </span>
            </div>
            <Input
              id="youtube-title"
              value={youtubeTitle}
              onChange={(e) => setYoutubeTitle(e.target.value.slice(0, YOUTUBE_TITLE_MAX_LENGTH))}
              placeholder={youtubeTitleFallback(caption)}
            />
            <p className="text-[11.5px] text-muted-foreground">
              Laissé vide : la première ligne de la légende sera utilisée.
            </p>
          </div>
        )}

        <div className="space-y-2.5 rounded-lg border border-border p-3">
          <div className="space-y-1.5">
            <Label htmlFor="composer-schedule" className="text-xs font-semibold">
              Programmation ({timezone})
            </Label>
            <DateTimePicker
              id="composer-schedule"
              value={dateTime}
              onChange={updateDateTime}
              timezone={timezone}
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={() => updateDateTime(tomorrowLocalAt(12, timezone))}>
              Demain 12h
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => updateDateTime(tomorrowLocalAt(18, timezone))}>
              Demain 18h
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => updateDateTime(inOneHourLocal(timezone))}>
              Dans 1 h
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => updateDateTime("")}>
              Effacer la date
            </Button>
          </div>
          <p className="text-[11.5px] text-muted-foreground">
            Sans date : enregistrez un simple brouillon, vous le programmerez plus tard.
          </p>
          {tiktokChecked && (
            <p className="text-[11.5px] text-muted-foreground">
              {tiktokDraftTiming === "now" ? (
                <>
                  Le brouillon TikTok est déposé <span className="font-medium text-foreground">dès la programmation</span>{" "}
                  dans vos notifications TikTok (vous le publiez depuis l’app quand vous voulez). L’horaire ci-dessus
                  s’applique aux autres plateformes.
                </>
              ) : (
                <>
                  Le brouillon TikTok arrive dans vos notifications TikTok{" "}
                  <span className="font-medium text-foreground">à l’heure prévue</span>, avec la légende envoyée sur
                  Telegram : il ne reste qu’à le publier depuis l’app.
                </>
              )}
            </p>
          )}
        </div>

        <p className="text-[12.5px] text-muted-foreground">
          {outgoing.length > 0 ? (
            <>
              Partira sur :{" "}
              <span className="font-medium break-words text-foreground">
                {outgoing.map((d) => (d.account ? `${platformName(d.platform)} (${d.account})` : platformName(d.platform))).join(", ")}
              </span>
            </>
          ) : (
            "Aucun compte coché : choisissez où publier."
          )}
          {isEditingExisting && isModified && " Vos modifications seront enregistrées avant l’envoi."}
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button
            onClick={() => submit("schedule")}
            disabled={isPending || !dateTime || mediaAssetIds.length === 0 || outgoing.length === 0}
            className="w-full sm:w-auto"
          >
            {isPending ? "Un instant…" : "Programmer"}
          </Button>
          <PublishNowButton
            onConfirm={() => submit("now")}
            disabled={isPending || mediaAssetIds.length === 0 || outgoing.length === 0}
            destinations={outgoing}
            className="w-full sm:w-auto"
          />
          <Button
            variant="outline"
            onClick={() => submit("draft")}
            disabled={isPending || mediaAssetIds.length === 0}
            className="w-full sm:w-auto"
          >
            Enregistrer le brouillon
          </Button>
        </div>
      </div>

      <div>
        <Tabs defaultValue="instagram">
          <TabsList>
            <TabsTrigger value="instagram">Instagram</TabsTrigger>
            <TabsTrigger value="tiktok">TikTok</TabsTrigger>
            <TabsTrigger value="youtube">YouTube</TabsTrigger>
          </TabsList>
          <TabsContent value="instagram">
            <PreviewMock media={selectedMedia[0] ?? null} extraCount={selectedMedia.length - 1} caption={fullCaption} />
          </TabsContent>
          <TabsContent value="tiktok">
            <PreviewMock media={selectedMedia[0] ?? null} extraCount={selectedMedia.length - 1} caption={fullCaption} />
          </TabsContent>
          <TabsContent value="youtube">
            <PreviewMock
              media={selectedMedia[0] ?? null}
              extraCount={selectedMedia.length - 1}
              caption={fullCaption}
              title={resolveYouTubeTitle(youtubeTitle, caption)}
            />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}

/**
 * Sélecteur de la frame de couverture d'un Reel Instagram (thumb_offset). L'utilisateur scrube la
 * vidéo ; la frame choisie (en ms) servira de couverture — la même seconde peut être choisie sur
 * TikTok au moment de finaliser pour une couverture identique sur les deux plateformes.
 */
function CoverFramePicker({
  videoUrl,
  valueMs,
  onChange,
}: {
  videoUrl: string;
  valueMs: number | null;
  onChange: (ms: number) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);

  function handleLoadedMetadata() {
    const v = videoRef.current;
    if (!v) return;
    setDuration(v.duration || 0);
    v.currentTime = valueMs != null ? Math.min(valueMs / 1000, v.duration || 0) : 0;
  }

  function handleSeek(seconds: number) {
    const v = videoRef.current;
    if (v) v.currentTime = seconds;
    onChange(Math.round(seconds * 1000));
  }

  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <Label className="text-xs font-semibold">Couverture du Reel</Label>
      <div className="flex gap-3">
        <video
          ref={videoRef}
          src={videoUrl}
          muted
          playsInline
          preload="metadata"
          onLoadedMetadata={handleLoadedMetadata}
          className="aspect-9/16 w-20 shrink-0 rounded-md bg-muted object-cover"
        />
        <div className="flex-1 space-y-1.5">
          <input
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={valueMs != null ? valueMs / 1000 : 0}
            onChange={(e) => handleSeek(Number(e.target.value))}
            disabled={duration === 0}
            className="w-full accent-primary"
            aria-label="Position de la frame de couverture"
          />
          <p className="text-[11.5px] text-muted-foreground">
            Frame à <span className="font-semibold tabular-nums">{((valueMs ?? 0) / 1000).toFixed(1)} s</span>
            {duration > 0 && ` / ${duration.toFixed(1)} s`} — choisissez la même seconde sur TikTok pour une couverture identique.
          </p>
        </div>
      </div>
    </div>
  );
}

function PreviewMock({
  media,
  extraCount,
  caption,
  title,
}: {
  media: MediaOption | null;
  extraCount: number;
  caption: string;
  /** Titre affiché en gras au-dessus de la description (aperçu YouTube). Absent pour IG/TikTok. */
  title?: string;
}) {
  return (
    <Card className="mx-auto max-w-xs overflow-hidden py-0">
      <div className="relative flex aspect-9/16 items-center justify-center bg-muted">
        {media ? (
          media.thumbnailUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={media.thumbnailUrl} alt="" className="size-full object-cover" />
          ) : media.isVideo ? (
            <FileVideo className="size-10 text-muted-foreground" />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={media.url} alt="" className="size-full object-cover" />
          )
        ) : (
          <p className="p-4 text-center text-[13.5px] text-muted-foreground">Sélectionnez un média</p>
        )}
        {extraCount > 0 && (
          <Badge className="absolute right-2 top-2" variant="secondary">
            +{extraCount}
          </Badge>
        )}
      </div>
      <CardContent className="space-y-1 py-3">
        {title && <p className="text-[12.5px] font-semibold text-foreground">{title}</p>}
        <p className="whitespace-pre-wrap text-[11.5px] text-muted-foreground">{caption || "Votre légende apparaîtra ici."}</p>
      </CardContent>
    </Card>
  );
}
