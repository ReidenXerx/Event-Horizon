/**
 * Owner's machine, 2026-12-03 18:51Z: "0 of 1677 enabled" was reported 5 s
 * after a FO4 -> Skyrim profile switch, and the list was healthy again with no
 * one touching it. The guard now reports a collapse only when a second look,
 * CONFIRM_MS later, still sees it.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eh-wipe-confirm-"));

vi.mock("../paths/appDataPaths", () => ({ getEventHorizonRoot: () => root }));
vi.mock("../../ui/runtime/ehRuntime", () => ({ getEHRuntime: () => ({ getSnapshot: () => ({ installBusy: false }) }) }));
vi.mock("../logging/ehLog", () => ({ ehLog: () => undefined }));

import { CONFIRM_MS, snapshotPath, startPluginWipeGuard } from "./pluginWipeGuard";

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const names = Array.from({ length: 40 }, (_, i) => `P${i}.esp`);
let enabled = true;
const state = (): unknown => ({
  settings: { profiles: { activeProfileId: "p1" } },
  persistent: { profiles: { p1: { gameId: "skyrimse" } } },
  session: { plugins: { pluginList: Object.fromEntries(names.map((n) => [n, { modId: "m" }])) } },
  loadOrder: Object.fromEntries(names.map((n, i) => [n, { enabled, loadOrder: i }])),
});

describe("the wipe notice waits for a second look", () => {
  const sent: unknown[] = [];
  const listeners: Array<() => void> = [];
  const api = {
    getState: state,
    sendNotification: (n: unknown) => sent.push(n),
    dismissNotification: () => undefined,
    onStateChange: (_p: string[], cb: () => void) => listeners.push(cb),
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("a collapse gone within CONFIRM_MS raises nothing; one that stays does", () => {
    fs.mkdirSync(path.dirname(snapshotPath("p1", root)), { recursive: true });
    fs.writeFileSync(
      snapshotPath("p1", root),
      JSON.stringify({ profileId: "p1", gameId: "skyrimse", savedAt: "2026-12-03T22:26:08.000Z", active: 40, entries: names.map((n, i) => ({ name: n, enabled: true, loadOrder: i })) }),
    );
    startPluginWipeGuard(api as never);

    // Mid-switch: everything off for a moment, then back.
    enabled = false;
    vi.advanceTimersByTime(10000); // first look: suspected
    enabled = true;
    listeners.forEach((l) => l());
    vi.advanceTimersByTime(CONFIRM_MS + 5000);
    expect(sent).toHaveLength(0);

    // A real one: still off on the second look.
    enabled = false;
    listeners.forEach((l) => l());
    vi.advanceTimersByTime(3000);
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(CONFIRM_MS);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).not.toContain("Fallout");
  });
});
