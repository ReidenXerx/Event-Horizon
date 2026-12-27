import { describe, expect, it } from "vitest";

import { unsplitBaseline } from "./repairPartitionedBaseline";

const entries = (...names: string[]): { name: string; enabled: boolean }[] =>
  names.map((name) => ({ name, enabled: name !== "Off.esp" }));

// blondecoffeebandit, fresh Ivy install on 0.2.157/0.2.158, 2026-12-27: the
// receipt recorded every .esp below every .esm, UFO4P below WorkshopFramework.
describe("unsplitBaseline", () => {
  const curator = ["MMF.esm", "unofficial fallout 4 patch.esp", "WorkshopFramework.esm", "Off.esp", "HUD.esm"];
  const split = entries("MMF.esm", "WorkshopFramework.esm", "HUD.esm", "unofficial fallout 4 patch.esp", "Off.esp");

  it("puts back the curator's order the old builds split by extension, keeping each entry's flags", () => {
    const fixed = unsplitBaseline(split, curator);
    expect(fixed?.map((e) => e.name)).toEqual(curator);
    expect(fixed?.find((e) => e.name === "Off.esp")?.enabled).toBe(false);
  });

  it("leaves a record that is already the curator's order alone", () => {
    expect(unsplitBaseline(entries(...curator), curator)).toBeUndefined();
  });

  it("leaves a record that is not exactly the old split alone", () => {
    const other = entries("WorkshopFramework.esm", "MMF.esm", "HUD.esm", "unofficial fallout 4 patch.esp", "Off.esp");
    expect(unsplitBaseline(other, curator)).toBeUndefined();
    expect(unsplitBaseline(split.slice(1), curator)).toBeUndefined();
  });
});
