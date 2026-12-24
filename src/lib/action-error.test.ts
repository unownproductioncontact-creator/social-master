// Réseau coupé pendant une action : sans rattrapage, l'écran d'erreur remplace toute la page et la saisie est
// perdue. Lecture du code source, faute de navigateur dans les tests : chaque action lancée d'un écran le prévoit.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../components");

it("chaque action lancée depuis un écran rattrape l'absence de réponse", () => {
  const files = readdirSync(ROOT, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
  const count = (text: string, part: string) => text.split(part).length - 1;
  const launches = files
    .map((file) => ({ file, source: readFileSync(path.join(ROOT, file), "utf8") }))
    .filter(({ source }) => source.includes("startTransition(async"));
  expect(launches.length).toBeGreaterThan(5);
  const unprotected = launches.filter(({ source }) => count(source, "noAnswerMessage(") < count(source, "startTransition(async"));
  expect(unprotected.map(({ file }) => file)).toEqual([]);
});
