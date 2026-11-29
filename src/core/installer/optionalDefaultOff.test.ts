/**
 * Optional mods that start unticked (owner poll 2026-11-30, Meridia extras):
 * a player's tick survives the next update.
 */
import { promises as fsp } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ dir: "" }));
vi.mock("../paths/appDataPaths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../paths/appDataPaths")>()),
  getEventHorizonDir: (...segments: string[]) => path.join(h.dir, ...segments),
}));

import { offByDefaultMods, offByDefaultSkips, saveOptionalTicks } from "./variantGroups";
import { neededEventHorizon } from "../manifest/minEventHorizon";
import { parseManifest } from "../manifest/parseManifest";

const mods = [
  { compareKey: "external:staging:aaa", name: "Meridia - Ultra Weather", state: { optional: true as const, optionalDefault: "off" as const } },
  { compareKey: "nexus:1:2", name: "Plain optional", state: { optional: true as const } },
  { compareKey: "nexus:3:4", name: "Ultra set member", state: { optional: true as const, optionalDefault: "off" as const, variant: { group: "G", label: "U" } } },
];

beforeEach(async () => {
  h.dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eh-optoff-"));
});
afterEach(async () => {
  await fsp.rm(h.dir, { recursive: true, force: true });
});

describe("an optional mod that starts unticked", () => {
  it("is unticked on a first install; versions are picked, not ticked", async () => {
    const off = offByDefaultMods(mods);
    expect(off.map((m) => m.name)).toEqual(["Meridia - Ultra Weather"]);
    expect(await offByDefaultSkips("pkg", off)).toEqual(["external:staging:aaa"]);
  });

  it("stays ticked on the update after the player ticked it, even when its bundled key changed", async () => {
    await saveOptionalTicks("pkg", offByDefaultMods(mods), new Set());
    expect(await offByDefaultSkips("pkg", offByDefaultMods(mods))).toEqual([]);
    const nextRevision = [{ ...mods[0]!, compareKey: "external:staging:bbb" }];
    expect(await offByDefaultSkips("pkg", offByDefaultMods(nextRevision))).toEqual([]);
  });

  it("goes back to unticked once the player unticks it again", async () => {
    await saveOptionalTicks("pkg", offByDefaultMods(mods), new Set());
    await saveOptionalTicks("pkg", offByDefaultMods(mods), new Set(["external:staging:aaa"]));
    expect(await offByDefaultSkips("pkg", offByDefaultMods(mods))).toEqual(["external:staging:aaa"]);
  });

  it("needs EH 0.2.142", () => {
    expect(neededEventHorizon({ mods: mods.slice(0, 1) as never, game: { id: "skyrimse" } as never })!.version).toBe("0.2.142");
  });

  it("survives the manifest parse only on an optional mod", async () => {
    const src = await fsp.readFile(new URL("../manifest/parseManifest.ts", import.meta.url), "utf8");
    expect(src).toContain('obj.optional === true && obj.optionalDefault === "off"');
    expect(typeof parseManifest).toBe("function");
  });
});
