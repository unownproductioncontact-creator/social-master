import Link from "next/link";
import { formatInTimeZone } from "date-fns-tz";
import { Card } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/status-badge";
import { platformLabel } from "@/components/ui/platform-chip";
import { buttonVariants } from "@/components/ui/button";
import { CopyCaptionButton } from "@/components/history/copy-caption-button";
import { AccountWarningNote } from "@/components/composer/account-warning-note";
import { RetryPost } from "@/components/composer/retry-post";
import { TikTokDoneButton } from "@/components/dashboard/tiktok-done-button";

/** Post en retard, bloqué ou en échec (getPostsToCheck). */
export type PostToCheck = {
  id: string;
  caption: string;
  /** Cibles concernées seulement ; `late` = heure dépassée et toujours rien de publié. */
  problems: {
    id: string;
    platform: string;
    account: string | null;
    late: boolean;
    scheduledAt: Date | null;
    errorMessage: string | null;
  }[];
  /** Relance possible d'un clic (retryKind). */
  retry: "late" | "check" | null;
};

/** Cible TikTok en mode brouillon arrivée dans l'inbox, en attente de finalisation manuelle. */
export type PendingTikTokDraft = {
  targetId: string;
  postId: string;
  caption: string;
  hashtags: string[];
  captionOverride: string | null;
};

/** Lignes affichées avant « Voir tout » : le bloc est en haut de page, il ne doit pas la remplir. */
const MAX_ROWS = 5;

/**
 * Bloc « À vérifier », en HAUT du tableau de bord : tout ce qui n'est pas parti comme prévu ou qui ne
 * partira pas sans une action. Masqué entièrement quand tout va bien.
 */
export function NeedsAttentionCard({
  posts,
  accountWarnings,
  timezone,
}: {
  posts: PostToCheck[];
  /** Un avertissement par compte à reconnecter (accountWarning). */
  accountWarnings: string[];
  timezone: string;
}) {
  if (posts.length === 0 && accountWarnings.length === 0) return null;
  const hasLate = posts.some((post) => post.problems.some((p) => p.late));

  return (
    <Card className="gap-0 border-destructive/40 py-0">
      <h2 className="border-b border-border px-[15px] py-3 text-[13.5px] font-semibold">À vérifier</h2>
      <div className="flex flex-col">
        {accountWarnings.map((warning) => (
          <div key={warning} className="border-b border-border px-[15px] py-[11px] last:border-b-0">
            <AccountWarningNote message={warning} />
          </div>
        ))}
        {posts.slice(0, MAX_ROWS).map((post) => {
          const late = post.problems.some((p) => p.late);
          return (
            <div key={post.id} className="space-y-2 border-b border-border px-[15px] py-[11px] last:border-b-0">
              <div className="flex items-start gap-3">
                <Link
                  href={`/composer/${post.id}`}
                  className="block min-w-0 flex-1 truncate text-[13.5px] font-semibold hover:underline"
                >
                  {post.caption || "(sans légende)"}
                </Link>
                <StatusBadge tone="err">{late ? "En retard" : "Échec"}</StatusBadge>
              </div>
              {post.problems.map((problem) => (
                <p key={problem.id} className="text-[12px] break-words text-destructive">
                  {platformLabel(problem.platform)}
                  {problem.account && ` (${problem.account})`} :{" "}
                  {problem.late && problem.scheduledAt
                    ? `prévu le ${formatInTimeZone(problem.scheduledAt, timezone, "dd/MM 'à' HH:mm")}, toujours pas publié.`
                    : (problem.errorMessage ?? "la publication a échoué.")}
                </p>
              ))}
              {post.retry ? (
                <RetryPost
                  postId={post.id}
                  kind={post.retry}
                  timezone={timezone}
                  destinations={post.problems.map(({ platform, account }) => ({ platform, account }))}
                />
              ) : (
                <Link href={`/composer/${post.id}`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Ouvrir le post
                </Link>
              )}
            </div>
          );
        })}
      </div>
      {posts.length > MAX_ROWS && (
        <p className="border-t border-border px-[15px] py-2.5 text-[12px] text-muted-foreground">
          Et {posts.length - MAX_ROWS} de plus :{" "}
          <Link
            href={`/history?filter=${hasLate ? "upcoming" : "failed"}`}
            className="font-semibold underline underline-offset-2"
          >
            voir dans l’historique
          </Link>
        </p>
      )}
    </Card>
  );
}

/**
 * « TikTok à finaliser » : la vidéo est dans l'app TikTok, l'utilisateur la publie lui-même en collant la
 * légende (CLAUDE.md §2 : pas de champ légende sur un brouillon). « C'est fait » la retire de la liste.
 */
export function TikTokToFinishCard({ drafts }: { drafts: PendingTikTokDraft[] }) {
  if (drafts.length === 0) return null;

  return (
    <Card className="gap-0 py-0">
      <h3 className="border-b border-border px-[15px] py-3 text-[13.5px] font-semibold">TikTok à finaliser</h3>
      <div className="flex flex-col">
        {drafts.slice(0, MAX_ROWS).map((draft) => (
          <div
            key={draft.targetId}
            className="flex flex-col gap-2 border-b border-border px-[15px] py-[11px] last:border-b-0 sm:flex-row sm:items-center sm:gap-3"
          >
            <Link
              href={`/composer/${draft.postId}`}
              className="block min-w-0 truncate text-[13.5px] font-semibold hover:underline sm:flex-1"
            >
              {draft.caption || "(sans légende)"}
            </Link>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <CopyCaptionButton
                caption={draft.caption}
                hashtags={draft.hashtags}
                captionOverride={draft.captionOverride}
              />
              <TikTokDoneButton targetId={draft.targetId} />
            </div>
          </div>
        ))}
      </div>
      <p className="border-t border-border px-[15px] py-2.5 text-[11.5px] text-muted-foreground">
        La vidéo vous attend dans les notifications de l’app TikTok.
        {drafts.length > MAX_ROWS && (
          <>
            {" "}
            <Link href="/history?filter=tiktok" className="font-semibold underline underline-offset-2">
              Voir les {drafts.length}
            </Link>
          </>
        )}
      </p>
    </Card>
  );
}
