/**
 * alasdairn's PC, 2026-12-04: `Vortex.exe --game skyrimse` with Skyrim already
 * active never activated the profile; the userlist state stayed empty while
 * userlist.yaml held 835 entries, and a later deploy left 0 of 2124 plugins on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../logging/ehLog", () => ({ ehLog: () => undefined }));

import { isHalfStarted, startHalfStartGuard, vortexHalfStarted } from "./halfStartGuard";

describe("isHalfStarted", () => {
  it("empty state with rules on disk is a half-start; anything else is not", () => {
    expect(isHalfStarted({ statePlugins: 0, diskPlugins: 835 })).toBe(true);
    expect(isHalfStarted({ statePlugins: undefined, diskPlugins: 835 })).toBe(true);
    expect(isHalfStarted({ statePlugins: 835, diskPlugins: 835 })).toBe(false);
    expect(isHalfStarted({ statePlugins: 0, diskPlugins: 0 })).toBe(false); // a player with no rules
    expect(isHalfStarted({ statePlugins: 0, diskPlugins: undefined })).toBe(false); // no userlist / not a LOOT game
  });
});

describe("startHalfStartGuard", () => {
  afterEach(() => vi.useRealTimers());

  it("warns once after the check delay, and clears when Vortex loads the userlist after all", () => {
    vi.useFakeTimers();
    const state: any = {
      settings: { profiles: { activeProfileId: "p1" } },
      persistent: { profiles: { p1: { gameId: "skyrimse" } } },
      userlist: { plugins: [], groups: [] },
    };
    const sent: any[] = [];
    const dismissed: string[] = [];
    let onUserlist: (() => void) | undefined;
    const api: any = {
      getState: () => state,
      sendNotification: (n: any) => sent.push(n),
      dismissNotification: (id: string) => dismissed.push(id),
      onStateChange: (_p: string[], cb: () => void) => (onUserlist = cb),
    };
    startHalfStartGuard(api, () => 835, 1000);
    vi.advanceTimersByTime(999);
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe("Vortex did not finish loading your plugins");
    expect(vortexHalfStarted()).toMatchObject({ gameId: "skyrimse" });

    state.userlist = { plugins: [{ name: "A.esp", after: ["B.esp"] }] };
    onUserlist?.();
    expect(vortexHalfStarted()).toBeUndefined();
    expect(dismissed).toEqual(["event-horizon-vortex-half-started"]);
  });
});
