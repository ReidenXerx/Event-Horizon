/**
 * Meridia "Base" / "PC Ultra" (Skyrim-collection, owner poll 2026-11-30): one
 * version pick switches a whole set of mods. Ultra replaces some Base mods and
 * adds others that Base does not have.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { neededEventHorizon } from "../manifest/minEventHorizon";
import {
  choicesOf,
  defaultVariantPicks,
  filesEveryGroupProvides,
  isSetGroup,
  picksFromSkipped,
  unpickedKeys,
  variantGroupsOf,
  versionSetProblems,
  type ModVariant,
} from "./variantGroups";

const mod = (compareKey: string, label: string, extra: Partial<ModVariant> = {}) => ({
  compareKey,
  name: compareKey,
  state: { optional: true as const, variant: { group: "Graphics", label, ...extra } as ModVariant },
});

const meridia = [
  mod("cs-base", "Base", { lowEnd: true, default: true }),
  mod("cs-ultra", "PC Ultra"),
  mod("tex-2k", "Base"),
  mod("tex-4k", "PC Ultra"),
  mod("physical-sky", "PC Ultra"),
  mod("height-fog", "PC Ultra"),
];
const groups = variantGroupsOf(meridia);

describe("a version that is a set of mods", () => {
  it("offers one choice per label, each with all its mods", () => {
    const choices = choicesOf(groups.get("Graphics")!);
    expect(choices.map((c) => [c.label, c.members.map((m) => m.compareKey)])).toEqual([
      ["Base", ["cs-base", "tex-2k"]],
      ["PC Ultra", ["cs-ultra", "tex-4k", "physical-sky", "height-fog"]],
    ]);
    expect(isSetGroup(groups.get("Graphics")!)).toBe(true);
  });

  it("installs every mod of the picked label and leaves out the rest", () => {
    const base = defaultVariantPicks(groups, new Map(), false);
    expect(unpickedKeys(groups, base).sort()).toEqual(["cs-ultra", "height-fog", "physical-sky", "tex-4k"]);
    const ultra = defaultVariantPicks(groups, new Map([["Graphics", "PC Ultra"]]), false);
    expect(unpickedKeys(groups, ultra).sort()).toEqual(["cs-base", "tex-2k"]);
  });

  it("pre-selects the low-end label on a Deck, even when Ultra was remembered elsewhere", () => {
    const ultraDefault = variantGroupsOf([mod("a", "Base", { lowEnd: true }), mod("b", "PC Ultra", { default: true }), mod("c", "PC Ultra")]);
    expect(defaultVariantPicks(ultraDefault, new Map(), true).get("Graphics")!.label).toBe("Base");
    expect(defaultVariantPicks(ultraDefault, new Map(), false).get("Graphics")!.label).toBe("PC Ultra");
    // A remembered pick wins over the low-end pre-selection, as for versions.
    expect(defaultVariantPicks(ultraDefault, new Map([["Graphics", "PC Ultra"]]), true).get("Graphics")!.label).toBe("PC Ultra");
  });

  it("reads the remembered label back from what the preview left out", () => {
    const picks = picksFromSkipped(groups, new Set(["cs-base", "tex-2k"]));
    expect(picks.get("Graphics")!.label).toBe("PC Ultra");
  });

  it("counts a file as reaching every player only when every label's set ships it", () => {
    const files: Record<string, string[]> = {
      "cs-base": ["CS.ini"],
      "cs-ultra": ["CS.ini"],
      "tex-2k": ["rock.dds"],
      "tex-4k": ["rock.dds"],
      "physical-sky": ["PhysicalSky.esp"],
      "height-fog": [],
    };
    expect([...filesEveryGroupProvides(groups, (k) => files[k]!)].sort()).toEqual(["CS.ini", "rock.dds"]);
  });

  it("refuses a group marking lowEnd or default on two labels", () => {
    const bad = variantGroupsOf([mod("a", "Base", { lowEnd: true }), mod("b", "PC Ultra", { lowEnd: true })]);
    expect(versionSetProblems(bad)).toEqual([expect.stringMatching(/marks lowEnd on 2 versions \(Base, PC Ultra\)/)]);
    // Two members of ONE label both marked is one label: fine.
    expect(versionSetProblems(variantGroupsOf([mod("a", "Base", { default: true }), mod("b", "Base", { default: true }), mod("c", "U")]))).toEqual([]);
  });

  it("keeps the one-mod-per-version case as it was", () => {
    const ivy = variantGroupsOf([mod("fg2048", "2048"), mod("fg1024", "1024", { lowEnd: true })]);
    expect(isSetGroup(ivy.get("Graphics")!)).toBe(false);
    expect(unpickedKeys(ivy, defaultVariantPicks(ivy, new Map(), true))).toEqual(["fg2048"]);
  });

  it("needs EH 0.2.142, and only for a real set", () => {
    const game = { id: "skyrimse" } as never;
    expect(neededEventHorizon({ mods: meridia as never, game })!.version).toBe("0.2.142");
    expect(neededEventHorizon({ mods: [mod("x", "A"), mod("y", "B")] as never, game })!.version).toBe("0.2.62");
  });

  it("the preview offers labels and the pick sends that label's mods", () => {
    const steps = readFileSync(new URL("../../ui/pages/install/steps.tsx", import.meta.url), "utf8");
    expect(steps).toContain("choicesOf(members).map((c) =>");
    expect(steps).toContain("onChange={(): void => props.onPick?.(keys, own)}");
    const session = readFileSync(new URL("../../ui/pages/install/installSession.ts", import.meta.url), "utf8");
    expect(session).toContain("skipped: !keep.has(key)");
  });
});
