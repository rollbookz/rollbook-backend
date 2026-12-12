import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The configuration page must not drift from the schema: a setting added to
// src/config.ts without a row in docs/configuration.md fails here.
describe("configuration reference", () => {
  const source = readFileSync("src/config.ts", "utf8");
  const doc = readFileSync("docs/configuration.md", "utf8");
  const settings = [...source.matchAll(/^ {4}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]!);

  it("finds the settings in the schema", () => {
    expect(settings.length).toBeGreaterThan(20);
    expect(settings).toContain("ROLLBOOK_RPC_URL");
  });

  it("lists every setting in a table row", () => {
    for (const name of settings) expect(doc, name).toContain(`| \`${name}\` |`);
  });

  it("lists nothing the schema no longer has", () => {
    const documented = [...doc.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)].map((m) => m[1]);
    for (const name of documented) expect(settings, name).toContain(name);
  });
});
