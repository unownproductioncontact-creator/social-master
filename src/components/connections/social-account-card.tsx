import { Card } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button, buttonVariants } from "@/components/ui/button";
import { ConfirmDeleteButton } from "@/components/ui/confirm-delete-button";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { PlatformChip } from "@/components/ui/platform-chip";
import { Input } from "@/components/ui/input";
import { VerifyAccountButton } from "@/components/connections/verify-account-button";
import { VideoLanguageSelect } from "@/components/connections/video-language-select";
import { disconnectSocialAccount, mergeSocialAccount, renameSocialAccount, setPrincipalAccount } from "@/lib/actions/social-accounts";
import { accountFullName } from "@/lib/social-accounts";
import type { SocialAccountStatus } from "@/generated/prisma/enums";
import { cn } from "@/lib/utils";

const STATUS_LABELS: Record<SocialAccountStatus, { label: string; tone: StatusTone }> = {
  ACTIVE: { label: "Connecté", tone: "ok" },
  NEEDS_REAUTH: { label: "Reconnexion requise", tone: "err" },
  REVOKED: { label: "Révoqué", tone: "muted" },
};

type ConnectedAccount = {
  id: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  status: SocialAccountStatus;
  accountType: string | null;
  /** Nom donné par l'utilisateur (« Principal », « Clips »…, §44). */
  label?: string | null;
  /** Langue parlée dans les vidéos de la chaîne YouTube (§47). */
  videoLanguage?: string | null;
};

export function SocialAccountCard({
  platformLabel,
  connectUrl,
  account,
  notice,
  info,
  upcoming = 0,
  disconnectNotice = [],
  multi = false,
  principal = false,
  replaced = false,
}: {
  platformLabel: string;
  connectUrl: string;
  account: ConnectedAccount | null;
  /** Action recommandée sur un compte actif (ex. autorisation à compléter) : met « Reconnecter » en avant. */
  notice?: string;
  /** À savoir sur ce compte, sans action à faire ici. */
  info?: string;
  /** Publications programmées sur ce compte, annoncées avant de le déconnecter. */
  upcoming?: number;
  /** Ce que la déconnexion supprime, une phrase par ligne. */
  disconnectNotice?: string[];
  /** Plusieurs comptes sur ce réseau (§44) : nom du compte mis en avant + champ pour le nommer. */
  multi?: boolean;
  /** Compte principal du réseau : utilisé quand un post ne précise pas de compte. */
  principal?: boolean;
  /** Compte déconnecté qu'une nouvelle connexion du même nom a remplacé (§45) : fusion proposée. */
  replaced?: boolean;
}) {
  const platformKey = platformLabel.toUpperCase();
  const needsAction = account ? account.status !== "ACTIVE" || Boolean(notice) : false;

  return (
    <Card className="gap-0 px-4 py-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <PlatformChip platform={platformKey} />
          {multi && account?.label && <span className="truncate text-[13px] font-semibold">{account.label}</span>}
          {multi && principal && <StatusBadge tone="muted">Principal</StatusBadge>}
        </div>
        {account && (
          <StatusBadge tone={STATUS_LABELS[account.status].tone}>
            {STATUS_LABELS[account.status].label}
          </StatusBadge>
        )}
      </div>

      {account ? (
        <div className="mt-3 space-y-2">
          {/* Les boutons passent sous le compte quand la carte est étroite : le @pseudo reste lisible. */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-[9rem] flex-1 items-center gap-3">
              <Avatar>
                {account.avatarUrl && <AvatarImage src={account.avatarUrl} alt={account.username} />}
                <AvatarFallback>{account.username.slice(0, 2).toUpperCase()}</AvatarFallback>
              </Avatar>
              <div className="min-w-0">
                <p className="truncate text-[13.5px] font-bold">@{account.username}</p>
                <p className="truncate text-[12.5px] text-muted-foreground">
                  {account.displayName || "—"}
                  {account.accountType && ` · ${account.accountType}`}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <VerifyAccountButton accountId={account.id} />
              {/* Relancer le flow OAuth sur un compte existant répare sans perte : le callback fait un
                  upsert (id conservé), tout l'historique de publications reste intact. Mis en avant
                  (variant default) quand une action est nécessaire, discret sinon. */}
              <a
                href={connectUrl}
                className={cn(
                  buttonVariants({ variant: needsAction && !replaced ? "default" : "outline", size: "sm" }),
                  "text-[12.5px]"
                )}
              >
                Reconnecter
              </a>
              <ConfirmDeleteButton
                onConfirm={disconnectSocialAccount.bind(null, account.id, upcoming)}
                title={`Déconnecter ${platformLabel} ${accountFullName({ ...account, label: account.label ?? null, platform: platformKey })} ?`}
                description={disconnectNotice.map((line) => (
                  <span key={line} className="mb-2 block last:mb-0">
                    {line}
                  </span>
                ))}
                triggerLabel="Déconnecter"
                confirmLabel="Déconnecter"
                pendingLabel="Déconnexion…"
                successMessage="Compte déconnecté."
                triggerClassName="text-[12.5px]"
              />
            </div>
          </div>
          {notice && account.status === "ACTIVE" && (
            <p className="text-[12.5px] text-amber-700 dark:text-amber-400">{notice}</p>
          )}
          {info && <p className="text-[12.5px] text-muted-foreground">{info}</p>}
          {account.status !== "ACTIVE" && upcoming > 0 && (
            <p className="text-[12.5px] text-destructive">
              {upcoming > 1
                ? `${upcoming} publications programmées sur ce compte risquent d’échouer.`
                : "1 publication programmée sur ce compte risque d’échouer."}
            </p>
          )}
          {multi && !principal && (
            <form action={setPrincipalAccount.bind(null, account.id)}>
              <Button type="submit" variant="outline" size="sm" className="text-[12.5px]">
                Définir comme principal
              </Button>
            </form>
          )}
          {multi && (
            // Nom du compte (§44) : c'est ce nom qu'on donne à Claude (« programme sur Clips ») et qu'affiche le composer.
            <form action={renameSocialAccount.bind(null, account.id)} className="flex items-center gap-2">
              <Input
                name="label"
                defaultValue={account.label ?? ""}
                placeholder={principal ? "Nom du compte (ex. Principal)" : "Nom du compte (ex. Clips)"}
                maxLength={40}
                className="h-8 text-[12.5px]"
                aria-label={`Nom du compte ${platformLabel} @${account.username}`}
              />
              <Button type="submit" variant="outline" size="sm" className="shrink-0 text-[12.5px]">
                Nommer
              </Button>
            </form>
          )}
          {platformKey === "YOUTUBE" && <VideoLanguageSelect accountId={account.id} language={account.videoLanguage ?? null} />}
          {replaced && (
            <div className="space-y-2 rounded-lg border border-border p-3">
              <p className="text-[12.5px]">
                Une nouvelle connexion du même nom remplace ce compte. Fusionnez-les : l’historique est conservé et ce compte
                refonctionne. Ne le déconnectez pas, son historique serait supprimé.
              </p>
              <ConfirmDeleteButton
                onConfirm={mergeSocialAccount.bind(null, account.id)}
                title={`Fusionner les deux comptes @${account.username} ?`}
                description="Les deux doivent être le même compte TikTok. Il n’en restera qu’un, connecté, avec toutes les publications des deux (passées et programmées). Cette opération ne peut pas être annulée."
                triggerLabel="Fusionner"
                confirmLabel="Fusionner"
                pendingLabel="Fusion…"
                successMessage="Comptes fusionnés."
                triggerVariant="default"
                confirmVariant="default"
                triggerClassName="text-[12.5px]"
              />
            </div>
          )}
          {needsAction && !replaced && (
            <p className="text-[12.5px] text-muted-foreground">
              Reconnexion sans perte : votre historique de publications est conservé.
              {account.status !== "ACTIVE" && " « Vérifier » affiche la raison exacte."}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-3 flex items-center justify-between gap-4">
          <p className="text-[12.5px] text-muted-foreground">Aucun compte connecté</p>
          <a href={connectUrl} className={cn(buttonVariants({ size: "sm" }))}>
            Connecter {platformLabel}
          </a>
        </div>
      )}
    </Card>
  );
}
