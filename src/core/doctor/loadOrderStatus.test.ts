import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setMasterFlagsForTest } from "../installer/masterFlagCache";

import {
  activeContextFromState,
  assessLoadOrder,
  assessReceiptOrder,
  buildRepinOrder,
  canReapply,
  currentOrderFromState,
  describeLoadOrder,
  driftSignature,
  nativeNamesFromState,
  orderOwner,
  previewRepin,
  replayMoves,
  type OrderReceipt,
} from "./loadOrderStatus";

const on = (...names: string[]): { name: string; enabled: boolean }[] => names.map((name) => ({ name, enabled: true }));

describe("assessLoadOrder", () => {
  const baseline = on("Skyrim.esm", "A.esp", "B.esp", "C.esp");
  const natives = new Set(["skyrim.esm"]);

  it("matches when the collection's plugins keep their order, whatever the user added between", () => {
    const status = assessLoadOrder({ baseline, current: on("A.esp", "Mine.esp", "B.esp", "Other.esp", "C.esp"), natives });
    expect(status).toEqual({ kind: "matches", owned: 3, extra: 2 });
    expect(describeLoadOrder(status).headline).toContain("3 collection plugin");
    expect(driftSignature(status)).toBe("");
  });

  it("drifts when two collection plugins swap, and names the pair", () => {
    const status = assessLoadOrder({ baseline, current: on("B.esp", "A.esp", "C.esp"), natives });
    expect(status.kind).toBe("drifted");
    if (status.kind !== "drifted") return;
    expect(status.drift.misordered).toEqual([{ name: "B.esp", expectedAfter: "A.esp" }]);
    expect(describeLoadOrder(status).tone).toBe("danger");
    expect(describeLoadOrder(status).headline).toContain("1 of 3");
    // The fingerprint ignores order and case, so the same drift is one event.
    expect(driftSignature(status)).toBe(driftSignature(assessLoadOrder({ baseline, current: on("b.esp", "a.esp", "C.esp"), natives })));
  });

  it("ignores natives on both sides — Vortex never writes them to loadOrder", () => {
    const status = assessLoadOrder({ baseline, current: on("A.esp", "B.esp", "C.esp", "Skyrim.esm"), natives });
    expect(status.kind).toBe("matches");
  });

  it("says why it cannot judge", () => {
    expect(assessLoadOrder({ baseline: undefined, current: on("A.esp") }).kind).toBe("no-baseline");
    expect(assessLoadOrder({ baseline: [], current: on("A.esp") }).kind).toBe("no-baseline");
    expect(assessLoadOrder({ baseline, current: undefined }).kind).toBe("not-applicable");
  });
});

describe("currentOrderFromState", () => {
  const state = {
    session: {
      plugins: {
        pluginList: {
          "skyrim.esm": { isNative: true },
          "b.esp": { modId: "b" },
          "a.esp": { modId: "a" },
          "off.esp": { modId: "o" },
        },
      },
    },
    loadOrder: {
      "a.esp": { name: "A.esp", enabled: true, loadOrder: 0 },
      "b.esp": { name: "B.esp", enabled: true, loadOrder: 1 },
    },
  };

  it("reads the non-native order Vortex holds, unplaced plugins last and off", () => {
    expect(currentOrderFromState(state)).toEqual([
      { name: "A.esp", enabled: true },
      { name: "B.esp", enabled: true },
      { name: "off.esp", enabled: false },
    ]);
    expect([...nativeNamesFromState(state)]).toEqual(["skyrim.esm"]);
    expect(currentOrderFromState({})).toBeUndefined();
  });
});

describe("previewRepin", () => {
  it("lists exactly the plugins the re-apply would move", () => {
    const baseline = on("A.esp", "B.esp", "C.esp");
    const current = on("Mine.esp", "C.esp", "A.esp", "B.esp");
    const preview = previewRepin(baseline, current);
    // Mine keeps its slot; the collection's three slots refill as A, B, C.
    // Only C changes places: A and B keep their order with everything else
    // and just shift up one index.
    expect(preview.total).toBe(4);
    expect(preview.moves).toEqual([{ name: "C.esp", from: 1, to: 3 }]);
    expect(previewRepin(baseline, on("A.esp", "B.esp", "C.esp")).moves).toEqual([]);
  });

  it("counts one plugin moved far as ONE move, not every plugin it passes (dalbert_88, 2026-12-27)", () => {
    const middle = Array.from({ length: 50 }, (_, i) => `P${i}.esp`);
    const baseline = on(...middle, "Late.esp");
    const current = on("Late.esp", ...middle);
    const preview = previewRepin(baseline, current);
    expect(preview.total).toBe(51);
    expect(preview.moves).toEqual([{ name: "Late.esp", from: 0, to: 50 }]);
  });
});

/**
 * The game loads every master before every regular plugin, and Vortex moves
 * them there at startup. A curator order with an .esl after an .esp is not the
 * order anyone loads (Ivy: LightPockets.esl after RobCoDynamicItemSorter.esp).
 */
describe("masters load first", () => {
  const baseline = on("A.esp", "LightPockets.esl", "B.esp", "HotkeyHub.esl");
  // Both .esp headers read: neither is a master.
  beforeEach(() => _setMasterFlagsForTest({ "A.esp": false, "B.esp": false, "Mine.esp": false }));
  afterEach(() => _setMasterFlagsForTest(undefined));


  it("is not drift when Vortex has moved the .esl files above the .esp files", () => {
    const status = assessLoadOrder({ baseline, current: on("LightPockets.esl", "HotkeyHub.esl", "A.esp", "B.esp") });
    expect(status).toEqual({ kind: "matches", owned: 4, extra: 0 });
  });

  it("still sees a real reorder among the regular plugins", () => {
    expect(assessLoadOrder({ baseline, current: on("LightPockets.esl", "HotkeyHub.esl", "B.esp", "A.esp") }).kind).toBe("drifted");
  });

  // coffeeblack1977, Ivy Rev 48, 2026-12-30: Fallout 4 rewrote plugins.txt at every
  // save load with the four late .esl files lifted in REVERSE, Event Horizon said
  // "3 moved" after every session, Re-apply put them back, the game moved them again.
  it("leaves the order among masters listed after a regular plugin to whoever writes the file", () => {
    const ivy = on("Base.esm", "A.esp", "LightPockets.esl", "FusionFramework.esl", "HotkeyHub.esl", "DistributionManager.esl");
    const gameWrote = on("Base.esm", "DistributionManager.esl", "HotkeyHub.esl", "FusionFramework.esl", "LightPockets.esl", "A.esp");
    expect(assessLoadOrder({ baseline: ivy, current: gameWrote })).toEqual({ kind: "matches", owned: 6, extra: 0 });
    // Still drift: one of them loading after a regular plugin it should precede...
    const below = on("Base.esm", "DistributionManager.esl", "HotkeyHub.esl", "FusionFramework.esl", "A.esp", "LightPockets.esl");
    expect(assessLoadOrder({ baseline: ivy, current: below }).kind).toBe("drifted");
    // ...and a master the curator placed among the masters moved below them.
    const baseMoved = on("DistributionManager.esl", "HotkeyHub.esl", "FusionFramework.esl", "LightPockets.esl", "Base.esm", "A.esp");
    expect(assessLoadOrder({ baseline: ivy, current: baseMoved }).kind).toBe("drifted");
    // A missing one is still missing, not hidden.
    const off = on("Base.esm", "DistributionManager.esl", "HotkeyHub.esl", "FusionFramework.esl", "A.esp");
    expect(assessLoadOrder({ baseline: ivy, current: off }).kind).toBe("plugins-off");
  });

  it("still sees a reorder among masters the curator placed with the masters", () => {
    const ivy = on("Base.esm", "Second.esm", "A.esp");
    expect(assessLoadOrder({ baseline: ivy, current: on("Second.esm", "Base.esm", "A.esp") }).kind).toBe("drifted");
  });

  it("re-applies an order the game can load, and the preview moves nothing", () => {
    const current = on("LightPockets.esl", "Mine.esp", "HotkeyHub.esl", "A.esp", "B.esp");
    expect(buildRepinOrder(baseline, current).map((p) => p.name)).toEqual(current.map((p) => p.name));
    expect(previewRepin(baseline, current).moves).toEqual([]);
  });

  // coffeeblack1977, Ivy 1.0.77, 2026-12-27: "unofficial fallout 4 patch.esp" is a
  // master by its header. Split by extension, Restore wrote it below
  // WorkshopFramework.esm and Workshop Framework said its scripts were overwritten.
  it("keeps a header-flagged master .esp among the masters, where the curator put it", () => {
    _setMasterFlagsForTest({ "unofficial fallout 4 patch.esp": true, "Mine.esp": false, "Late.esp": false });
    const ivy = on("Model And Material Fixes.esm", "unofficial fallout 4 patch.esp", "WorkshopFramework.esm", "Late.esp", "HUDFramework.esm");
    const current = on("Model And Material Fixes.esm", "unofficial fallout 4 patch.esp", "WorkshopFramework.esm", "HUDFramework.esm", "Mine.esp", "Late.esp");
    expect(assessLoadOrder({ baseline: ivy, current }).kind).toBe("matches");
    const merged = buildRepinOrder(ivy, current).map((p) => p.name);
    expect(merged.indexOf("unofficial fallout 4 patch.esp")).toBeLessThan(merged.indexOf("WorkshopFramework.esm"));
    expect(merged).toEqual(current.map((p) => p.name));
  });

  it("leaves a .esp whose header was not read where the curator put it", () => {
    _setMasterFlagsForTest(undefined);
    const ivy = on("unofficial fallout 4 patch.esp", "WorkshopFramework.esm");
    const current = on("unofficial fallout 4 patch.esp", "WorkshopFramework.esm");
    expect(assessLoadOrder({ baseline: ivy, current }).kind).toBe("matches");
    expect(buildRepinOrder(ivy, current).map((p) => p.name)).toEqual(["unofficial fallout 4 patch.esp", "WorkshopFramework.esm"]);
  });
});

/**
 * Vortex holds ONE order — the active game's active profile — and its
 * `set-plugin-list` handler takes no game and no profile. A verdict about any
 * other receipt's order is noise with a Re-apply button that writes into the
 * wrong order.
 */
describe("whose order it is", () => {
  const receipt = (over: Partial<OrderReceipt> = {}): OrderReceipt => ({
    packageId: "pkg-ivy",
    packageName: "Ivy 2",
    packageVersion: "1.0.11",
    gameId: "skyrimse",
    vortexProfileId: "prof-ivy",
    vortexProfileName: "Ivy 2",
    installedAt: "2026-09-01T10:00:00.000Z",
    rulesApplication: { baselinePluginOrder: on("A.esp", "B.esp") },
    ...over,
  });

  /** A real-shaped Vortex state: active profile in settings, plugins in session + loadOrder. */
  const stateOn = (activeProfileId: string, order: string[]): unknown => ({
    settings: { profiles: { activeProfileId } },
    persistent: {
      profiles: {
        "prof-ivy": { gameId: "skyrimse", name: "Ivy 2" },
        default: { gameId: "skyrimse", name: "Default" },
        "prof-fo4": { gameId: "fallout4", name: "Fallout 4" },
      },
    },
    session: { plugins: { pluginList: Object.fromEntries(order.map((n) => [n.toLowerCase(), {}])) } },
    loadOrder: Object.fromEntries(order.map((n, i) => [n.toLowerCase(), { name: n, enabled: true, loadOrder: i }])),
  });

  it("reads the active game and profile from settings, not the profile object", () => {
    expect(activeContextFromState(stateOn("default", []))).toEqual({ gameId: "skyrimse", profileId: "default", profileName: "Default" });
    expect(activeContextFromState({}).gameId).toBeUndefined();
  });

  it("does not judge a receipt for another game against the active game's order", () => {
    // The same two names, swapped, in FALLOUT 4's order: compared, it is drift.
    const r = receipt();
    const status = assessReceiptOrder({ receipt: r, receipts: [r], state: stateOn("prof-fo4", ["B.esp", "A.esp"]) });
    expect(status).toEqual({ kind: "not-active-game", gameId: "skyrimse", activeGameId: "fallout4" });
    expect(canReapply(status)).toBe(false);
  });

  it("does not judge a receipt installed into another profile", () => {
    const r = receipt();
    const status = assessReceiptOrder({ receipt: r, receipts: [r], state: stateOn("default", ["B.esp", "A.esp"]) });
    expect(status).toEqual({ kind: "other-profile", profileName: "Ivy 2" });
    expect(canReapply(status)).toBe(false);
    expect(describeLoadOrder(status).headline).toMatch(/Installed in profile "Ivy 2"/);
  });

  it("judges the receipt in its own profile", () => {
    const r = receipt();
    const status = assessReceiptOrder({ receipt: r, receipts: [r], state: stateOn("prof-ivy", ["B.esp", "A.esp"]) });
    expect(status.kind).toBe("drifted");
    expect(canReapply(status)).toBe(true);
  });

  it("gives the order to the NEWEST install into the profile; the older one is superseded", () => {
    const older = receipt();
    const newer = receipt({
      packageId: "pkg-other",
      packageName: "Other",
      packageVersion: "2.0.0",
      installedAt: "2026-09-05T10:00:00.000Z",
      rulesApplication: { baselinePluginOrder: on("B.esp", "A.esp") },
    });
    const receipts = [older, newer];
    const state = stateOn("prof-ivy", ["B.esp", "A.esp"]);
    const olderStatus = assessReceiptOrder({ receipt: older, receipts, state });
    expect(olderStatus).toEqual({ kind: "superseded", by: "Other v2.0.0" });
    expect(canReapply(olderStatus)).toBe(false);
    expect(driftSignature(olderStatus)).toBe("");
    expect(assessReceiptOrder({ receipt: newer, receipts, state }).kind).toBe("matches");
    // Receipts arrive in readdir order; the owner does not depend on it.
    expect(orderOwner([newer, older], activeContextFromState(state))).toBe(newer);
    expect(orderOwner([older, newer], activeContextFromState(state))).toBe(newer);
  });

  it("does not hand the order to a newer run that never applied one", () => {
    const older = receipt();
    const stopped = receipt({ packageId: "pkg-stopped", installedAt: "2026-09-05T10:00:00.000Z", finishingSkipped: ["plugin order"] });
    const state = stateOn("prof-ivy", ["A.esp", "B.esp"]);
    expect(orderOwner([older, stopped], activeContextFromState(state))).toBe(older);
    expect(assessReceiptOrder({ receipt: stopped, receipts: [older, stopped], state }).kind).toBe("not-applied");
    expect(assessReceiptOrder({ receipt: older, receipts: [older, stopped], state }).kind).toBe("matches");
  });
});

/**
 * Settled with the user: a curator plugin switched off (or never installed),
 * with the relative order intact, is its own status — no drift notification,
 * no Re-apply offer, no wording blaming the sort.
 */
describe("a curator plugin switched off is not drift", () => {
  const baseline = on("A.esp", "B.esp", "C.esp");

  it("is its own status: nothing to re-apply, no notification signature, no blame on the sort", () => {
    const status = assessLoadOrder({
      baseline,
      current: [
        { name: "A.esp", enabled: true },
        { name: "B.esp", enabled: false },
        { name: "C.esp", enabled: true },
      ],
    });
    expect(status).toEqual({ kind: "plugins-off", owned: 2, extra: 0, missing: ["B.esp"] });
    expect(canReapply(status)).toBe(false);
    expect(driftSignature(status)).toBe("");
    const said = describeLoadOrder(status);
    expect(said.headline).toMatch(/^1 curator plugin off/);
    expect([said.headline, ...said.detail].join(" ")).not.toMatch(/sort/i);
  });

  it("does not re-announce a real drift because a plugin was also switched off", () => {
    const moved = assessLoadOrder({ baseline, current: on("B.esp", "A.esp", "C.esp") });
    const movedAndOff = assessLoadOrder({ baseline, current: [...on("B.esp", "A.esp"), { name: "C.esp", enabled: false }] });
    expect(moved.kind).toBe("drifted");
    expect(movedAndOff.kind).toBe("drifted");
    expect(driftSignature(movedAndOff)).toBe(driftSignature(moved));
  });
});

/**
 * The card's preview and the re-apply build their order with one function,
 * from one source. They used to differ — enabled-only recorded names in the
 * preview, every recorded name in the heal — and the probe that found it:
 * baseline [A, D(off), B] against [D, B, A] previewed [D, A, B] and wrote
 * [A, D, B].
 */
describe("the preview and the re-apply build one order", () => {
  const baseline = [
    { name: "A.esp", enabled: true },
    { name: "D.esp", enabled: false },
    { name: "B.esp", enabled: true },
  ];
  const current = [
    { name: "D.esp", enabled: false },
    { name: "B.esp", enabled: true },
    { name: "A.esp", enabled: true },
  ];

  it("gives a plugin the curator shipped switched off its curator slot — the install's rule", () => {
    expect(buildRepinOrder(baseline, current)).toEqual([
      { name: "A.esp", enabled: true },
      { name: "D.esp", enabled: false },
      { name: "B.esp", enabled: true },
    ]);
  });

  it("previews exactly the order the re-apply writes", () => {
    const preview = previewRepin(baseline, current);
    const written = buildRepinOrder(baseline, current).map((p) => p.name);
    expect(replayMoves(current.map((p) => p.name), preview.moves)).toEqual(written);
    expect(preview).toEqual({
      total: 3,
      // D and B keep their order with each other; only A changes places.
      moves: [{ name: "A.esp", from: 2, to: 0 }],
    });
  });

  it("keeps every plugin's enabled flag as it is — an ordering operation asserts none", () => {
    const flags = buildRepinOrder(on("A.esp", "B.esp"), [
      { name: "B.esp", enabled: false },
      { name: "Mine.esp", enabled: true },
      { name: "A.esp", enabled: true },
    ]);
    expect(flags).toEqual([
      { name: "A.esp", enabled: true },
      { name: "Mine.esp", enabled: true },
      { name: "B.esp", enabled: false },
    ]);
  });
});
