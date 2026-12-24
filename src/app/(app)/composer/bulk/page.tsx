import { verifySession, getCurrentUser } from "@/lib/dal";
import { db } from "@/lib/db";
import { getPublicMediaUrl } from "@/lib/storage";
import { getBulkQuotaInfo } from "@/lib/actions/bulk-info";
import { BulkComposer } from "@/components/bulk/bulk-composer";
import { AccountWarningNote } from "@/components/composer/account-warning-note";
import { PageHeader } from "@/components/layout/page-header";
import { accountWarning } from "@/lib/account-warning";
import { accountFullName, platformName, principalAccount } from "@/lib/social-accounts";

/**
 * Page « Publication en masse » (LOT L5) : uploader plusieurs vidéos et tout paramétrer/programmer
 * depuis UNE seule page. Server component : il résout côté serveur les données lourdes (médias prêts,
 * URLs publiques via le proxy, snapshot des quotas) puis délègue toute l'interactivité au composant
 * client `BulkComposer`.
 */

/**
 * Reconstitue un nom lisible depuis la clé de stockage `media/{userId}/{uuid}-{nom_de_fichier}`
 * (voir buildStorageKey). On retire le préfixe UUID pour n'afficher que le nom d'origine « safe ».
 */
function displayNameFromStorageKey(storageKey: string): string {
  const base = storageKey.split("/").pop() ?? storageKey;
  // Le préfixe est un UUID v4 (36 caractères) suivi d'un tiret ; on l'enlève s'il est présent.
  const match = base.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(.+)$/i);
  return match ? match[1] : base;
}

export default async function BulkComposerPage() {
  const session = await verifySession();
  const user = await getCurrentUser();
  const timezone = user?.timezone ?? "Europe/Paris";

  const [mediaAssets, accounts, quota] = await Promise.all([
    db.mediaAsset.findMany({
      where: { userId: session.userId, status: "READY" },
      orderBy: { createdAt: "desc" },
    }),
    db.socialAccount.findMany({ where: { userId: session.userId } }),
    getBulkQuotaInfo(),
  ]);

  // Le mode masse est pensé pour la vidéo (une vidéo = une publication), mais on autorise aussi les
  // images déjà présentes dans la médiathèque (elles resteront des posts photo valides). On expose
  // tous les médias READY ; l'UI distingue vidéo/image par `isVideo`.
  const libraryMedia = mediaAssets.map((m) => ({
    id: m.id,
    name: displayNameFromStorageKey(m.storageKey),
    url: getPublicMediaUrl(m.storageKey),
    thumbnailUrl: m.thumbnailKey ? getPublicMediaUrl(m.thumbnailKey) : null,
    mimeType: m.mimeType,
    isVideo: m.mimeType.startsWith("video/"),
  }));

  // Plusieurs comptes sur un même réseau (§44) : la publication en masse ne vise que les principaux.
  const hasSeveralAccounts = ["INSTAGRAM", "TIKTOK", "YOUTUBE"].some(
    (platform) => accounts.filter((a) => a.platform === platform).length > 1
  );

  const principals = (["TIKTOK", "INSTAGRAM", "YOUTUBE"] as const).map((p) => principalAccount(accounts, p));
  const [tiktok, instagram, youtube] = principals.map((account) =>
    account ? { name: accountFullName(account), warning: accountWarning(account) } : undefined
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Publication en masse"
        description="Importez plusieurs vidéos, réglez légende, hashtags, horaires et plateformes pour tout le lot, puis programmez d'un coup."
      />
      {hasSeveralAccounts && (
        <div className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-[12.5px] text-amber-700 dark:text-amber-400">
          <p>
            Tout le lot part sur vos comptes principaux :{" "}
            <span className="font-semibold">
              {principals
                .flatMap((account) => (account ? `${platformName(account.platform)} ${accountFullName(account)}` : []))
                .join(", ")}
            </span>
            .
          </p>
          <p>Pour une autre chaîne, créez les posts un par un ou demandez à Claude.</p>
        </div>
      )}
      {[tiktok, instagram, youtube].map(
        (account) => account?.warning && <AccountWarningNote key={account.warning} message={account.warning} />
      )}

      <BulkComposer
        libraryMedia={libraryMedia}
        accounts={{ tiktok, instagram, youtube }}
        initialQuota={quota}
        timezone={timezone}
      />
    </div>
  );
}
