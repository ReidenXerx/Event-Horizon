/**
 * A mod the retry pass recovered gets the curator's plugin on/off.
 *
 * masonmcpoopiedoo, Ivy Rev 42 (2026-12-16): a run with stalled downloads left
 * all 34 IvyWorld_*.esp of one bundled mod off while the curator had them on.
 * The main pass sets plugin state in 7b0; the retry pass came after it and
 * only re-pinned the order.
 */
import { describe, expect, it } from "vitest";

import { recoveredPluginCorrections, recoveredPluginNames } from "./repairPluginState";

const manifest = {
  plugins: {
    order: [
      { name: "IvyWorld_CW01.esp", enabled: true },
      { name: "IvyWorld_CW02.esp", enabled: true },
      { name: "Unwanted.esp", enabled: false },
      { name: "Other.esp", enabled: true },
    ],
  },
} as never;

const ivyWorld = {
  state: {
    stagingFiles: [
      { path: "IvyWorld_CW01.esp", size: 1 },
      { path: "IvyWorld_CW01 - Main.ba2", size: 1 },
      { path: "IvyWorld_CW02.esp", size: 1 },
      { path: "Unwanted.esp", size: 1 },
      { path: "meshes/Nested.esp", size: 1 },
    ],
  },
} as never;

describe("recoveredPluginCorrections", () => {
  it("switches on the recovered mod's plugins the curator had on, and off the one they had off", () => {
    const fixes = recoveredPluginCorrections(manifest, [ivyWorld], new Set(), [
      { name: "IvyWorld_CW01.esp", enabled: false },
      { name: "IvyWorld_CW02.esp", enabled: false },
      { name: "Unwanted.esp", enabled: true },
      { name: "Other.esp", enabled: false },
    ]);
    expect(fixes).toEqual([
      { name: "IvyWorld_CW01.esp", enabled: true },
      { name: "IvyWorld_CW02.esp", enabled: true },
      { name: "Unwanted.esp", enabled: false },
    ]);
  });

  it("leaves plugins of mods it did not recover alone, and those already right", () => {
    const fixes = recoveredPluginCorrections(manifest, [], new Set(["vortex-1"]), [
      { name: "IvyWorld_CW01.esp", enabled: true, modId: "vortex-1" },
      { name: "IvyWorld_CW02.esp", enabled: false, modId: "vortex-1" },
      { name: "Other.esp", enabled: false, modId: "vortex-2" },
    ]);
    expect(fixes).toEqual([{ name: "IvyWorld_CW02.esp", enabled: true }]);
  });

  it("returns nothing for a plugin Vortex has not listed or the curator never had", () => {
    expect(
      recoveredPluginCorrections(manifest, [ivyWorld], new Set(), [
        { name: "PlayerOwn.esp", enabled: false },
        { name: "Fallout4.esm", enabled: false, isNative: true },
      ]),
    ).toEqual([]);
  });

  it("reads only root plugins from the curator's staging copy", () => {
    expect(recoveredPluginNames([ivyWorld])).toEqual(["ivyworld_cw01.esp", "ivyworld_cw02.esp", "unwanted.esp"]);
  });
});
