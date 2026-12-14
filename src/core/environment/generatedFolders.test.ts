/**
 * Folders a collection's mod writes while the game runs (rcro, Ivy Rev 42,
 * 2026-12-14): Faster Cell Lookup fills `Data/CellOffsets` with hundreds of
 * cache files, and every update's clean-game scan moved them aside as "not
 * part of the collection". The curator declares the folder per mod
 * (`externalMods[id].generatedFolders`); the scan leaves it in place.
 */
import { promises as fsp } from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadOrCreateCollectionConfig } from "../manifest/collectionConfig";
import { generatedFolderPrefixes } from "../volatileFiles";
import { classifyGameFolder, type FolderEntry, type VanillaList } from "./gameFolderScan";

const e = (p: string): FolderEntry => ({ path: p, size: 1, mtimeMs: 0 });

describe("generatedFolderPrefixes", () => {
  it("places a mod's folder under Data, a dinput mod's under the game root, and skips other types", () => {
    expect(
      generatedFolderPrefixes([
        { state: { generatedFolders: ["CellOffsets"] } },
        { state: { modType: "", generatedFolders: ["F4SE\\Plugins\\Cache/"] } },
        { state: { modType: "dinput", generatedFolders: ["ReShade-Cache"] } },
        { state: { modType: "enb", generatedFolders: ["enbcache"] } },
        { state: {} },
        {},
      ]),
    ).toEqual(["data/celloffsets/", "data/f4se/plugins/cache/", "reshade-cache/"]);
  });

  it("returns nothing for a manifest without a mod list", () => {
    expect(generatedFolderPrefixes(undefined)).toEqual([]);
  });
});

describe("the clean-game scan and generated folders", () => {
  const vanilla: VanillaList = {
    kind: "known",
    source: "steam",
    detail: "fixture",
    files: [{ path: "Fallout4.exe", size: 1, required: true }],
    ownedRootPrefixes: [],
  };
  const entries = [e("Data/CellOffsets/015E7DCCE21C1DE4"), e("Data/CellOffsets/0257B50D0ED483A4"), e("Data/CellOffsetsOld.esp")];
  const run = (generatedFolders?: readonly string[]) =>
    classifyGameFolder({
      entries,
      vanilla,
      deployed: new Set(),
      creations: { names: new Set(), stems: new Set() },
      declared: new Set(),
      ...(generatedFolders !== undefined ? { generatedFolders } : {}),
    });

  it("offers the files for cleaning when no mod declares the folder", () => {
    expect(run().unmanaged.map((x) => x.path)).toEqual([
      "Data/CellOffsets/015E7DCCE21C1DE4",
      "Data/CellOffsets/0257B50D0ED483A4",
      "Data/CellOffsetsOld.esp",
    ]);
  });

  it("leaves files inside a declared folder in place, and only inside it", () => {
    const report = run(generatedFolderPrefixes([{ state: { generatedFolders: ["CellOffsets"] } }]));
    expect(report.unmanaged.map((x) => x.path)).toEqual(["Data/CellOffsetsOld.esp"]);
    expect(report.counts.volatile).toBe(2);
  });
});

describe("generatedFolders in the collection config", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eh-config-genfolders-"));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const write = (entry: Record<string, unknown>) =>
    fsp.writeFile(
      path.join(dir, "ivy.json"),
      JSON.stringify({
        schemaVersion: 1,
        packageId: "0456490d-525b-49e3-92d2-5c6e617990be",
        externalMods: { "nexus:104401:1": entry },
      }),
      "utf8",
    );

  it("loads a folder, trailing slash and backslashes normalised", async () => {
    await write({ generatedFolders: ["CellOffsets/", "F4SE\\Plugins\\Cache"] });
    const { config } = await loadOrCreateCollectionConfig({ configDir: dir, slug: "ivy" });
    expect(Object.values(config.externalMods)[0]?.generatedFolders).toEqual(["CellOffsets", "F4SE/Plugins/Cache"]);
  });

  it("refuses a folder outside the mod's folder", async () => {
    await write({ generatedFolders: ["../Saves"] });
    await expect(loadOrCreateCollectionConfig({ configDir: dir, slug: "ivy" })).rejects.toThrow(/generatedFolders/);
  });
});
