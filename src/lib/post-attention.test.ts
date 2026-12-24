import { describe, expect, it } from "vitest";
import { isTargetLate, isTikTokFinalized, retryKind, withTikTokFinalized } from "@/lib/post-attention";

const now = new Date("2026-12-24T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

describe("isTargetLate", () => {
  it("en retard après 10 min sans publication, pas avant", () => {
    expect(isTargetLate({ status: "PENDING", scheduledAt: minutesAgo(11) }, now)).toBe(true);
    expect(isTargetLate({ status: "PROCESSING", scheduledAt: minutesAgo(11) }, now)).toBe(true);
    expect(isTargetLate({ status: "PENDING", scheduledAt: minutesAgo(5) }, now)).toBe(false);
    expect(isTargetLate({ status: "PUBLISHED", scheduledAt: minutesAgo(600) }, now)).toBe(false);
    expect(isTargetLate({ status: "PENDING", scheduledAt: null }, now)).toBe(false);
  });

  it("vidéo programmée chez YouTube : laisse le temps de la vérification", () => {
    expect(isTargetLate({ status: "PLATFORM_SCHEDULED", scheduledAt: minutesAgo(60) }, now)).toBe(false);
    expect(isTargetLate({ status: "PLATFORM_SCHEDULED", scheduledAt: minutesAgo(120) }, now)).toBe(true);
  });
});

describe("retryKind", () => {
  const failed = (errorCode: string | null) => ({ status: "FAILED", errorCode });

  it("propose la relance selon le code ; « à vérifier » l'emporte", () => {
    expect(retryKind([failed("late_not_published")])).toBe("late");
    expect(retryKind([failed("check_before_retry")])).toBe("check");
    expect(retryKind([failed("late_not_published"), failed("check_before_retry")])).toBe("check");
    expect(retryKind([failed("autre_erreur"), { status: "PUBLISHED", errorCode: null }])).toBeNull();
  });

  it("pas de relance tant qu'un autre réseau du post attend son heure", () => {
    expect(retryKind([failed("late_not_published"), { status: "PENDING", errorCode: null }])).toBeNull();
  });
});

it("« C'est fait » garde les autres options du brouillon TikTok", () => {
  const options = withTikTokFinalized({ draftTiming: "now" }, now);
  expect(options).toEqual({ draftTiming: "now", finalized: now.toISOString() });
  expect(isTikTokFinalized(options)).toBe(true);
  expect(isTikTokFinalized({ draftTiming: "now" })).toBe(false);
  expect(isTikTokFinalized(null)).toBe(false);
});
