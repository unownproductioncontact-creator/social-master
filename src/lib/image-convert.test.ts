import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const stored = new Map<string, Buffer>();

vi.mock("@/lib/storage", () => ({
  objectExists: vi.fn(async (key: string) => stored.has(key)),
  getObjectBuffer: vi.fn(async (key: string) => stored.get(key)!),
  putObjectBuffer: vi.fn(async (key: string, body: Buffer) => void stored.set(key, body)),
}));

const { ensureJpegVersion } = await import("@/lib/image-convert");

beforeEach(() => stored.clear());

describe("ensureJpegVersion", () => {
  it.each(["png", "webp"] as const)("%s transparent → fond blanc, pas noir", async (format) => {
    const transparent = sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
    stored.set("a", await transparent.toFormat(format).toBuffer());

    const key = await ensureJpegVersion("a", `image/${format}`);

    const pixels = await sharp(stored.get(key)!).raw().toBuffer();
    expect([...pixels].every((v) => v >= 250)).toBe(true);
  });

  it("photo tournée par son orientation EXIF → remise à l'endroit dans le JPEG", async () => {
    const photo = sharp({ create: { width: 20, height: 10, channels: 3, background: "#336699" } });
    stored.set("b", await photo.withMetadata({ orientation: 6 }).webp().toBuffer());

    const key = await ensureJpegVersion("b", "image/webp");

    expect(await sharp(stored.get(key)!).metadata()).toMatchObject({ format: "jpeg", width: 10, height: 20 });
  });
});
