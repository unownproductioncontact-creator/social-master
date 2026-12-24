import Link from "next/link";
import { formatInTimeZone } from "date-fns-tz";
import { getISOWeek, parseISO } from "date-fns";
import { fr } from "date-fns/locale";
import { SquarePen, Layers } from "lucide-react";
import { verifySession, getCurrentUser } from "@/lib/dal";
import { db } from "@/lib/db";
import { StatCard } from "@/components/ui/stat-card";
import { PageHeader } from "@/components/layout/page-header";
import { buttonVariants } from "@/components/ui/button";
import {
  UpcomingPostsCard,
  type UpcomingPost,
} from "@/components/dashboard/upcoming-posts-card";
import { WeekCalendarCard } from "@/components/dashboard/week-calendar-card";
import { ConnectionsCard } from "@/components/dashboard/connections-card";
import { NeedsAttentionCard, TikTokToFinishCard } from "@/components/dashboard/needs-attention-card";
import { OnboardingCard } from "@/components/dashboard/onboarding-card";
import { AutoRefresh } from "@/components/util/auto-refresh";
import { accountTagger } from "@/lib/account-view";
import { accountWarning } from "@/lib/account-warning";
import { getPostsToCheck, getTikTokDraftsToFinish, getUpcomingPosts } from "@/lib/dashboard-data";

/** Miniature réelle du premier média : thumbnailKey d'une vidéo, sinon storageKey d'une image. */
function firstThumbnailKey(
  postMedia: { mediaAsset: { storageKey: string; mimeType: string; thumbnailKey: string | null } }[]
): string | null {
  const asset = postMedia[0]?.mediaAsset;
  if (!asset) return null;
  if (asset.mimeType.startsWith("video/")) return asset.thumbnailKey ?? null;
  return asset.storageKey;
}

export default async function DashboardPage() {
  const session = await verifySession();
  const user = await getCurrentUser();
  const timezone = user?.timezone ?? "Europe/Paris";

  const now = new Date();
  const in72h = new Date(now.getTime() + 72 * 3600 * 1000);
  const in30dAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000);

  // Repères de calendrier dans le fuseau du user (jour/semaine « locaux »).
  const dayKey = (d: Date) => formatInTimeZone(d, timezone, "yyyy-MM-dd");
  const todayKey = dayKey(now);
  // Lundi de la semaine locale courante : jour de la semaine ISO (1=lundi … 7=dimanche).
  // Ancré sur la DATE CIVILE locale (todayKey) convertie en minuit UTC, puis recul de (isoDow-1)
  // jours UTC (toujours 24 h) : robuste aux bascules d'heure d'été (soustraire des multiples plats
  // de 24 h à l'instant absolu `now` pouvait faire basculer la date à ±1 h de minuit un jour de DST).
  const isoDow = Number(formatInTimeZone(now, timezone, "i"));
  const mondayKey = formatInTimeZone(
    new Date(parseISO(`${todayKey}T00:00:00Z`).getTime() - (isoDow - 1) * 24 * 3600 * 1000),
    "UTC",
    "yyyy-MM-dd"
  );

  // Requêtes SÉQUENTIELLES : le moteur `prisma dev` local ferme la connexion (P1017) sous
  // requêtes concurrentes avec includes imbriqués (cf. CLAUDE.md §15) ; en prod le coût est
  // de quelques ms sur des requêtes de cette taille.
  const upcoming = await getUpcomingPosts(session.userId, now);
  // Publiés des 30 derniers jours (updatedAt = horodatage de passage à PUBLISHED pour ce projet).
  const recentPublished = await db.post.findMany({
    where: { userId: session.userId, status: "PUBLISHED", updatedAt: { gte: in30dAgo } },
    select: { id: true, updatedAt: true },
  });
  const failuresCount = await db.post.count({
    where: {
      userId: session.userId,
      status: { in: ["FAILED", "PARTIALLY_PUBLISHED"] },
    },
  });
  const publishedCount30d = recentPublished.length;
  const postsToCheck = await getPostsToCheck(session.userId, now);
  const tiktokDrafts = await getTikTokDraftsToFinish(session.userId, now);
  const accounts = await db.socialAccount.findMany({
    where: { userId: session.userId },
    select: { id: true, platform: true, username: true, status: true, label: true },
    orderBy: { createdAt: "asc" },
  });

  const tagAccount = accountTagger(accounts);
  const accountWarnings = accounts.flatMap((a) => accountWarning(a) ?? []);

  // ——— Stat 1 : programmées (72 h), retards compris ———
  const in72hPosts = upcoming.filter((p) => p.at <= in72h);
  const scheduledTodayCount = in72hPosts.filter((p) => dayKey(p.at) === todayKey).length;

  // ——— Stat 2 : publiées (30 j) ———
  const publishedThisWeek = recentPublished.filter((p) => dayKey(p.updatedAt) >= mondayKey).length;

  // ——— Liste « Prochaines publications » : posts qui ont encore quelque chose à envoyer (P2-2) ———
  const upcomingCards: UpcomingPost[] = upcoming.slice(0, 6).map((post) => ({
    id: post.id,
    caption: post.caption,
    status: post.status,
    late: post.late,
    thumbnailKey: firstThumbnailKey(post.postMedia),
    targets: post.postTargets.map((t) => ({
      id: t.id,
      platform: t.platform,
      scheduledAt: t.scheduledAt,
      accountLabel: tagAccount(t.socialAccount),
    })),
  }));

  // ——— Mini-calendrier : semaine locale courante + pips des jours ayant ≥1 post programmé ———
  // Les jours sont construits à minuit UTC à partir de la date locale (yyyy-MM-dd) puis affichés en
  // UTC, de sorte que le numéro affiché soit exactement le jour calendaire local, sans décalage.
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const base = parseISO(`${mondayKey}T00:00:00Z`);
    return new Date(base.getTime() + i * 24 * 3600 * 1000);
  });
  const scheduledDayKeys = new Set(upcoming.map((p) => dayKey(p.at)));
  const monthLabel = formatInTimeZone(now, timezone, "MMMM yyyy", { locale: fr });
  const weekNumber = getISOWeek(parseISO(`${todayKey}T00:00:00Z`));

  return (
    <div className="space-y-4">
      <AutoRefresh intervalMs={60000} />
      <PageHeader
        title={`Bonjour${user?.name ? `, ${user.name}` : ""} 👋`}
        description="Voici l’état de votre planificateur."
        actions={
          <>
            <Link href="/composer/bulk" className={buttonVariants({ variant: "outline" })}>
              <Layers className="size-4" />
              Publication en masse
            </Link>
            <Link href="/composer" className={buttonVariants({ variant: "default" })}>
              <SquarePen className="size-4" />
              Créer un post
            </Link>
          </>
        }
      />

      {accounts.length === 0 && <OnboardingCard />}

      <NeedsAttentionCard
        posts={postsToCheck.map((post) => ({
          ...post,
          problems: post.problems.map((t) => ({ ...t, account: tagAccount(t.socialAccount) })),
        }))}
        accountWarnings={accountWarnings}
        timezone={timezone}
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard
          label="Programmées (72 h)"
          value={in72hPosts.length}
          delta={`${scheduledTodayCount} aujourd’hui`}
          deltaTone="accent"
        />
        <StatCard
          label="Publiées (30 j)"
          value={publishedCount30d}
          delta={`+${publishedThisWeek} cette semaine`}
          deltaTone="accent"
        />
        {failuresCount > 0 ? (
          <Link
            href="/history?filter=failed"
            className="group block rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <StatCard
              label="Échecs à corriger"
              value={failuresCount}
              delta="À corriger en priorité"
              deltaTone="err"
              className="transition-colors group-hover:border-destructive/40"
            />
          </Link>
        ) : (
          <StatCard
            label="Échecs à corriger"
            value={failuresCount}
            delta="Tout est en ordre"
            deltaTone="ok"
          />
        )}
      </div>

      <div className="grid items-start gap-3 grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          <UpcomingPostsCard posts={upcomingCards} now={now} timezone={timezone} />
          <TikTokToFinishCard
            drafts={tiktokDrafts.map((target) => ({
              targetId: target.id,
              postId: target.postId,
              caption: target.post.caption,
              hashtags: target.post.hashtags,
              captionOverride: target.captionOverride,
            }))}
          />
        </div>
        <div className="flex flex-col gap-3">
          <WeekCalendarCard
            weekDays={weekDays}
            monthLabel={monthLabel}
            weekNumber={weekNumber}
            todayKey={todayKey}
            scheduledDayKeys={scheduledDayKeys}
          />
          <ConnectionsCard accounts={accounts} />
        </div>
      </div>
    </div>
  );
}
