/**
 * `game.userOwnedMasters` reaches the player.
 *
 * The install refuses a game missing one of these files, so a build that
 * writes them and a parser that drops them would be the sixth write-only field
 * in this format (see nativePluginsRoundTrip.test.ts) — and every player would
 * be told nothing, as before. Absent and empty must stay different: absent is
 * "never recorded", empty is "needs none".
 */
import { describe, expect, it } from "vitest";

import { buildManifest } from "./buildManifest";
import { parseManifest } from "./parseManifest";

const buildWith = (userOwnedMasters: string[] | undefined): string => {
  const { manifest } = buildManifest({
    snapshot: { exportedAt: "2026-09-24T00:00:00.000Z", gameId: "skyrimse", profileId: "p", count: 0, mods: [] },
    package: { id: "11111111-2222-4333-8444-555555555555", name: "Test Collection", version: "1.0.0", author: "A Curator" },
    game: { version: "1.6.1179.0", ...(userOwnedMasters !== undefined ? { userOwnedMasters } : {}) },
    vortex: { version: "1.13.7", deploymentMethod: "hardlink" },
  } as never);
  return JSON.stringify(manifest);
};

const rawWith = (game: Record<string, unknown>): string => {
  const manifest = JSON.parse(buildWith(undefined)) as { game: Record<string, unknown> };
  manifest.game = { ...manifest.game, ...game };
  return JSON.stringify(manifest);
};

describe("game.userOwnedMasters reaches the player", () => {
  it("survives build and parse, in the order the build wrote", () => {
    const files = ["_ResourcePack.esl", "ccBGSSSE001-Fish.esm", "ccQDRSSE001-SurvivalMode.esl"];
    expect(parseManifest(buildWith(files)).manifest.game.userOwnedMasters).toEqual(files);
  });

  it("keeps empty as empty and absent as absent", () => {
    expect(parseManifest(buildWith([])).manifest.game.userOwnedMasters).toEqual([]);
    expect("userOwnedMasters" in parseManifest(buildWith(undefined)).manifest.game).toBe(false);
  });

  it("reads a shape it does not know as not recorded, and skips entries it does not know, never failing the package", () => {
    const odd = parseManifest(rawWith({ userOwnedMasters: { files: ["ccBGSSSE001-Fish.esm"] } }));
    expect("userOwnedMasters" in odd.manifest.game).toBe(false);
    const mixed = parseManifest(rawWith({ userOwnedMasters: ["ccBGSSSE001-Fish.esm", { file: "x.esl" }, "", 7] }));
    expect(mixed.manifest.game.userOwnedMasters).toEqual(["ccBGSSSE001-Fish.esm"]);
  });
});

describe("game.userOwnedMasterTitles reaches the player", () => {
  const titlesBuild = (userOwnedMasterTitles: Record<string, string> | undefined): string => {
    const { manifest } = buildManifest({
      snapshot: { exportedAt: "2026-12-06T00:00:00.000Z", gameId: "fallout4", profileId: "p", count: 0, mods: [] },
      package: { id: "11111111-2222-4333-8444-555555555555", name: "Test Collection", version: "1.0.0", author: "A Curator" },
      game: {
        version: "1.11.240.0",
        userOwnedMasters: ["ccBGSFO4044-HellfirePowerArmor.esl"],
        ...(userOwnedMasterTitles !== undefined ? { userOwnedMasterTitles } : {}),
      },
      vortex: { version: "1.13.7", deploymentMethod: "hardlink" },
    } as never);
    return JSON.stringify(manifest);
  };

  it("survives build and parse; empty or absent is not written", () => {
    const titles = { "ccbgsfo4044-hellfirepowerarmor.esl": "Hellfire Power Armor" };
    expect(parseManifest(titlesBuild(titles)).manifest.game.userOwnedMasterTitles).toEqual(titles);
    expect("userOwnedMasterTitles" in parseManifest(titlesBuild({})).manifest.game).toBe(false);
    expect("userOwnedMasterTitles" in parseManifest(titlesBuild(undefined)).manifest.game).toBe(false);
  });

  it("keeps only string titles, keyed lower-case, never failing the package", () => {
    const odd = parseManifest(rawWith({ userOwnedMasterTitles: { "ccA.esl": "A", "ccB.esl": 7, "ccC.esl": " " } }));
    expect(odd.manifest.game.userOwnedMasterTitles).toEqual({ "cca.esl": "A" });
    expect("userOwnedMasterTitles" in parseManifest(rawWith({ userOwnedMasterTitles: ["A"] })).manifest.game).toBe(false);
  });
});
