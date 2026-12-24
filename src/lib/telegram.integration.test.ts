// Alertes Telegram : résultat réel de l'envoi, bon destinataire, jeton jamais écrit. Base locale réelle,
// `fetch` simulé (aucun appel à Telegram).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { db } = await import("@/lib/db");
const { notifyTelegram, setTelegramChat, telegramSettingsFor } = await import("@/lib/telegram");

const EMAILS = ["vitest-tg-owner@test.local", "vitest-tg-friend@test.local"];
const TOKEN = "123:SECRET";
const saved = { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
let owner: string;
let friend: string;
const fetchMock = vi.fn();

const sentTo = () => fetchMock.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string).chat_id);

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: { in: EMAILS } } });
  // Le propriétaire est le plus ancien compte de la base.
  owner = (await db.user.create({ data: { email: EMAILS[0], passwordHash: "x", createdAt: new Date("2000-01-01") } })).id;
  friend = (await db.user.create({ data: { email: EMAILS[1], passwordHash: "x" } })).id;
});

beforeEach(async () => {
  process.env.TELEGRAM_BOT_TOKEN = TOKEN;
  process.env.TELEGRAM_CHAT_ID = "1000";
  await db.user.updateMany({ where: { id: { in: [owner, friend] } }, data: { telegramChatId: null } });
  fetchMock.mockReset().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const [key, value] of [["TELEGRAM_BOT_TOKEN", saved.token], ["TELEGRAM_CHAT_ID", saved.chat]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await db.user.deleteMany({ where: { email: { in: EMAILS } } });
});

describe("destinataire", () => {
  it("propriétaire et alertes techniques → conversation du serveur ; un autre utilisateur → rien", async () => {
    expect(await notifyTelegram("technique")).toEqual({ sent: true });
    expect(await notifyTelegram("à moi", { userId: owner })).toEqual({ sent: true });
    expect(await notifyTelegram("à lui", { userId: friend })).toMatchObject({ sent: false, reason: expect.any(String) });
    expect(sentTo()).toEqual(["1000", "1000"]);
  });

  it("conversation enregistrée par l'utilisateur : elle passe avant", async () => {
    expect(await setTelegramChat(friend, " 2000 ")).toEqual({});
    await notifyTelegram("à lui", { userId: friend });
    expect(sentTo()).toEqual(["2000"]);
  });
});

describe("résultat réel", () => {
  it("refus de Telegram : sent false avec une raison utile", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementation(async () => Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }));
    expect(await notifyTelegram("x")).toMatchObject({ sent: false, reason: expect.stringMatching(/\/start/) });
    fetchMock.mockImplementation(async () => Response.json({ ok: false, description: "Unauthorized" }, { status: 401 }));
    expect((await notifyTelegram("x")).reason).toMatch(/jeton du bot/);
  });

  it("panne : ne lève pas, délai maximal posé, jeton absent des journaux", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementation(async (url: string) => {
      throw new TypeError(`Failed to parse URL from ${url}`);
    });
    expect(await notifyTelegram("x")).toMatchObject({ sent: false, reason: expect.any(String) });
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
  });

  it("bot non configuré : dit pourquoi, sans appel", async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(await notifyTelegram("x")).toMatchObject({ sent: false, reason: expect.stringMatching(/pas configuré/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("réglages", () => {
  it("état réel par utilisateur", async () => {
    expect(await telegramSettingsFor(owner)).toEqual({ active: true, botConfigured: true, chatId: null });
    expect(await telegramSettingsFor(friend)).toEqual({ active: false, botConfigured: true, chatId: null });
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(await telegramSettingsFor(owner)).toMatchObject({ active: false, botConfigured: false });
  });

  it("identifiant invalide ou conversation d'un autre compte : refus ; vide = retirer", async () => {
    expect((await setTelegramChat(friend, "@moi")).error).toMatch(/nombre/);
    expect((await setTelegramChat(friend, "1000")).error).toMatch(/autre compte/);
    await setTelegramChat(owner, "3000");
    expect((await setTelegramChat(friend, "3000")).error).toMatch(/autre compte/);
    expect(await setTelegramChat(owner, "")).toEqual({});
    expect((await db.user.findUniqueOrThrow({ where: { id: owner } })).telegramChatId).toBeNull();
  });
});
