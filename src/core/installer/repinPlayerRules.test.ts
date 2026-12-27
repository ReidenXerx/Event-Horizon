/**
 * Vex (Ivy, 2026-10-27): a LOOT rule put WCLI_Vault111.esp and its previs
 * after his own The Labour Exchange; Sort honoured it, and "Re-apply curator's
 * order" put WCLI back above it. The re-pin now keeps the player's own rules.
 */
import { describe, expect, it } from "vitest";

import { assessLoadOrder, ruleMovedPlugins } from "../doctor/loadOrderStatus";
import { repinCuratorOrder } from "./repinPluginOrder";
import { readPlayerRules, readUserPluginMasters } from "./userPluginMasters";

const CURATOR = ["A.esp", "WCLI_Vault111.esp", "WCLI_Vault111_Previs.esp", "B.esp"];
// After Sort with the rule: Labour moved WCLI later, so the collection's
// slots are no longer in the curator's sequence.
const SORTED = ["A.esp", "B.esp", "Labour.esp", "WCLI_Vault111.esp", "WCLI_Vault111_Previs.esp"];

const stateWith = (userlist: unknown[]): unknown => ({
  session: { plugins: { pluginList: {} } },
  userlist: { plugins: userlist },
});

describe("the re-pin keeps the player's own LOOT rules", () => {
  it("without the rule, re-apply puts WCLI back above the player's plugin (the report)", () => {
    expect(repinCuratorOrder(CURATOR, SORTED, {})).toEqual([
      "A.esp",
      "WCLI_Vault111.esp",
      "Labour.esp",
      "WCLI_Vault111_Previs.esp",
      "B.esp",
    ]);
  });

  it("a collection plugin ruled after the player's moves below it, as LOOT's Sort puts it", async () => {
    const rules = await readUserPluginMasters(
      stateWith([
        { name: "wcli_vault111.esp", after: ["labour.esp"] },
        { name: "wcli_vault111_previs.esp", after: [{ name: "labour.esp" }] },
      ]),
      CURATOR,
    );
    // Sort's placement stands: Labour is not lifted (the 10-27 version lifted it above B).
    expect(repinCuratorOrder(CURATOR, SORTED, rules)).toEqual(SORTED);
  });

  it("the player's plugin ruled after a collection plugin moves below it", async () => {
    const rules = await readUserPluginMasters(stateWith([{ name: "Labour.esp", after: ["B.esp"] }]), CURATOR);
    const out = repinCuratorOrder(CURATOR, SORTED, rules);
    expect(out.indexOf("Labour.esp")).toBeGreaterThan(out.indexOf("B.esp"));
    expect(out.filter((n) => n !== "Labour.esp")).toEqual(CURATOR);
  });

  it("a rule between two collection plugins is the curator's call, not kept", async () => {
    const rules = await readUserPluginMasters(stateWith([{ name: "A.esp", after: ["B.esp"] }]), CURATOR);
    expect(rules).toEqual({});
  });

  it("does not lift the player's plugin above its own master", () => {
    const rules = { "wcli_vault111.esp": ["Labour.esp"], "labour.esp": ["A.esp"] };
    const order = ["B.esp", "WCLI_Vault111.esp", "A.esp", "Labour.esp"];
    const out = repinCuratorOrder(["B.esp", "WCLI_Vault111.esp", "A.esp"], order, rules);
    expect(out.indexOf("Labour.esp")).toBeGreaterThan(out.indexOf("A.esp"));
  });
});

/**
 * alasdairn's PC, Meridia 1.0.56, 2026-12-02: the HS player homes moved after
 * Lux.esp (his own, late on purpose) were put back at #150 by every "Re-apply
 * curator's order". Owner poll 2026-12-04: Re-apply honours the player's LOOT
 * rules; the plugin ruled AFTER moves down, whichever side owns it.
 */
describe("Re-apply honours the player's rule by moving the collection's plugin (Meridia HS homes after Lux)", () => {
  const curator = ["A.esp", "HS.esp", "HSPatch.esp", "B.esp", "C.esp"];
  const rules = { "hs.esp": ["Lux.esp"] };

  it("before: the old raise would have dragged Lux up above the HS home", () => {
    // What alasdairn saw, without the rule: HS back in its curator slot above Lux.
    const out = repinCuratorOrder(curator, ["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"], {});
    expect(out.indexOf("HS.esp")).toBeLessThan(out.indexOf("Lux.esp"));
  });

  it("the HS home stays below Lux and Lux keeps its late slot", () => {
    const sorted = ["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"];
    const out = repinCuratorOrder(curator, sorted, { ...rules, "hspatch.esp": ["HS.esp"] });
    expect(out).toEqual(["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"]);
  });

  it("a collection patch of the moved plugin follows it down (its masters are in the map)", () => {
    // Rule just added, nothing sorted yet: Lux at the end.
    const out = repinCuratorOrder(curator, ["A.esp", "HS.esp", "HSPatch.esp", "B.esp", "C.esp", "Lux.esp"], {
      ...rules,
      "hspatch.esp": ["HS.esp"],
    });
    expect(out).toEqual(["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"]);
  });

  it("with no rules of the player's own, the curator's order comes back whole", () => {
    const out = repinCuratorOrder(curator, ["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"], {});
    expect(out.filter((n) => n !== "Lux.esp")).toEqual(curator);
  });

  it("readPlayerRules keeps the player's rule and drops the curator's own", () => {
    const state = stateWith([
      { name: "HS.esp", after: ["Lux.esp"] },
      { name: "B.esp", after: ["A.esp"] },
    ]);
    expect(readPlayerRules(state, curator)).toEqual({ "hs.esp": ["Lux.esp"] });
  });

  it("the drift check does not call the rule's move drift, nor the patch that followed", () => {
    const current = ["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp"];
    expect([...ruleMovedPlugins(curator, current, rules)].sort()).toEqual(["hs.esp", "hspatch.esp"]);
    const on = (n: string[]) => n.map((name) => ({ name, enabled: true }));
    expect(assessLoadOrder({ baseline: on(curator), current: on(current) }).kind).toBe("drifted");
    expect(assessLoadOrder({ baseline: on(curator), current: on(current), playerRules: rules }).kind).toBe("matches");
  });

  it("a rule the curator's order already keeps freezes nothing (tersival, Ivy 1.0.72, 2026-12-15)", () => {
    // SensibleXC77Tweaks after KingGath: KingGath (his own) already loads above it,
    // and LOOT has left B and C swapped further down.
    // A is a master: an .esl after a regular .esp is not an order the game loads.
    const curatorList = ["A.esm", "Tweaks.esl", "B.esp", "C.esp", "D.esp"];
    const current = ["KingGath.esm", "A.esm", "Tweaks.esl", "C.esp", "B.esp", "D.esp"];
    const ruled = { "tweaks.esl": ["KingGath.esm"] };
    expect([...ruleMovedPlugins(curatorList, current, ruled)]).toEqual([]);
    expect(repinCuratorOrder(curatorList, current, ruled)).toEqual(["KingGath.esm", ...curatorList]);
    const on = (n: string[]) => n.map((name) => ({ name, enabled: true }));
    expect(assessLoadOrder({ baseline: on(curatorList), current: on(current), playerRules: ruled }).kind).toBe("drifted");
  });

  it("freezes only what followed the moved plugin down, not everything after it (coffeeblack1977, Ivy 1.0.77, 2026-12-27)", () => {
    // HS ruled after Lux; LOOT carried HS and its patch below Lux. The 40
    // plugins the curator put after B already load below Lux in their own
    // order: they are not the rule's doing and stay checked, so a swap among
    // them is drift.
    const late = Array.from({ length: 40 }, (_, i) => `L${String(i).padStart(2, "0")}.esp`);
    const curatorLong = [...curator, ...late];
    const swapped = [...late];
    [swapped[30], swapped[31]] = [swapped[31]!, swapped[30]!];
    const current = ["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp", ...swapped];
    expect([...ruleMovedPlugins(curatorLong, current, rules)].sort()).toEqual(["hs.esp", "hspatch.esp"]);
    const on = (n: string[]) => n.map((name) => ({ name, enabled: true }));
    const status = assessLoadOrder({ baseline: on(curatorLong), current: on(current), playerRules: rules });
    expect(status.kind).toBe("drifted");
    if (status.kind !== "drifted") return;
    expect(status.owned).toBe(43);
    expect(status.drift.misordered).toEqual([{ name: "L31.esp", expectedAfter: "L30.esp" }]);
    // And a Re-apply fixes that swap while HS stays below Lux.
    const out = repinCuratorOrder(curatorLong, current, rules);
    expect(out).toEqual(["A.esp", "B.esp", "C.esp", "Lux.esp", "HS.esp", "HSPatch.esp", ...late]);
  });

  it("still calls real drift drift: B and C swapped stays drifted with the rule", () => {
    const current = ["A.esp", "C.esp", "B.esp", "Lux.esp", "HS.esp", "HSPatch.esp"];
    const on = (n: string[]) => n.map((name) => ({ name, enabled: true }));
    expect(assessLoadOrder({ baseline: on(curator), current: on(current), playerRules: rules }).kind).toBe("drifted");
  });
});
