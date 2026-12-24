/**
 * Publication Instagram SANS doublon — module PUR (dépendances injectées), testé sans base ni réseau.
 *
 * Même leçon que les brouillons TikTok (§27) et les vidéos Facebook (§40) : `media_publish` peut aboutir
 * alors que sa réponse se perd. Le conteneur prêt est donc noté AVANT l'appel ; une nouvelle tentative lit
 * son statut au lieu d'en publier un second.
 */
import { isClearRefusal, UnverifiedPublishError } from "@/lib/errors";

export type InstagramPost = { id: string; permalink: string | null };

export type InstagramDeliveryDeps = {
  /** Conteneur prêt noté par une tentative précédente. */
  existing: string | null;
  /** Crée un conteneur et attend qu'il soit prêt : rien n'est encore en ligne. */
  prepare: () => Promise<string>;
  save: (containerId: string | null) => Promise<void>;
  status: (containerId: string) => Promise<string>;
  /** Appelé juste avant de publier ; peut lever (heure trop dépassée). */
  beforePublish: () => void;
  publish: (containerId: string) => Promise<InstagramPost>;
  /** Retrouve sur le compte le média déjà publié par ce conteneur (null : introuvable). */
  findPublished: () => Promise<InstagramPost | null>;
};

/** Renvoie le média publié, ou null s'il est en ligne mais introuvable (Story, liste illisible). */
export async function deliverInstagram(deps: InstagramDeliveryDeps): Promise<InstagramPost | null> {
  const find = () => deps.findPublished().catch(() => null);
  let containerId = deps.existing;

  if (containerId) {
    const status = await deps.status(containerId).catch(() => null);
    if (status === "PUBLISHED") return find();
    if (status === "ERROR" || status === "EXPIRED") {
      // Ce conteneur ne sera jamais en ligne : on repart d'un neuf.
      await deps.save(null);
      containerId = null;
    } else if (status !== "FINISHED") {
      throw new UnverifiedPublishError(`statut du conteneur Instagram : ${status ?? "illisible"}`, true);
    }
  }
  if (!containerId) {
    deps.beforePublish();
    containerId = await deps.prepare();
    await deps.save(containerId);
  }

  deps.beforePublish();
  try {
    return await deps.publish(containerId);
  } catch (err) {
    const refused = isClearRefusal(err);
    // À la reprise, un refus ne dit rien de la première demande : elle a pu publier ce conteneur.
    if (refused && containerId !== deps.existing) throw err;
    const status = await deps.status(containerId).catch(() => null);
    if (status === "PUBLISHED") return find();
    if (refused && status) throw err;
    throw new UnverifiedPublishError(err instanceof Error ? err.message : String(err), true);
  }
}

const norm = (caption: string | undefined) => (caption ?? "").replace(/\s+/g, " ").trim();
/** Écart toléré entre notre horloge et celle de Meta. */
const CLOCK_MARGIN_MS = 60_000;

/**
 * Le média publié par notre envoi, parmi les plus récents du compte : même légende, mis en ligne après le
 * début de l'envoi, et pas déjà rattaché à une autre publication (deux posts à légende identique).
 */
export function pickPublishedMedia<T extends { id: string; caption?: string; timestamp?: string }>(
  items: readonly T[],
  sent: { caption: string; startedAt: Date; knownIds: ReadonlySet<string> }
): T | null {
  const matches = items.filter(
    (m) =>
      !sent.knownIds.has(m.id) &&
      norm(m.caption) === norm(sent.caption) &&
      Date.parse(m.timestamp ?? "") >= sent.startedAt.getTime() - CLOCK_MARGIN_MS
  );
  // Liste du plus récent au plus ancien : le premier publié après le début de l'envoi est le nôtre.
  return matches.at(-1) ?? null;
}
