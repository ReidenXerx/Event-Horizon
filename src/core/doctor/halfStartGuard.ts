/**
 * ──────────────────────────────────────────────────────────────────────
 * Vortex started without loading the active profile's plugins.
 *
 * alasdairn's PC, 2026-12-04: three restarts ran `Vortex.exe --game
 * skyrimse` while Skyrim was already the active game. Vortex activates the
 * active profile at startup only when the command line names no game and no
 * profile; the `--game` path asks for the profile that is already active, and
 * nothing happens. Those starts never logged "synching plugins": Vortex's
 * plugin writer did not load plugins.txt and wrote nothing, the userlist and
 * loadOrder state stayed empty, and a mod disable + deploy then left 0 of his
 * 2124 plugins enabled. The next plain start read the good file back.
 *
 * The tell EH can see: Vortex's LOOT userlist state is still empty well after
 * the start while `<Vortex userData>/<gameId>/userlist.yaml` holds plugin
 * entries (EH logged loadorder.player-rules.from-disk on exactly the three
 * half-starts and on neither good start). Then this warns once, and the
 * control channel refuses deploys and plugin writes (vortex-half-started)
 * until Vortex is restarted normally.
 * ──────────────────────────────────────────────────────────────────────
 */
import type { types } from "@nexusmods/vortex-api";

import { ehLog } from "../logging/ehLog";

export const HALF_START_NOTIFICATION_ID = "event-horizon-vortex-half-started";
/** How long after Event Horizon starts the check runs: a normal start loads the userlist within seconds. */
export const HALF_START_CHECK_MS = 60000;

export type HalfStartLook = {
  /** Entries in Vortex's state.userlist.plugins, or undefined when the slice is absent. */
  statePlugins: number | undefined;
  /** Plugin entries in userlist.yaml on disk, or undefined when there is none or it cannot be read. */
  diskPlugins: number | undefined;
};

/** Pure: does this look like a start that never activated the profile? */
export function isHalfStarted(look: HalfStartLook): boolean {
  return (look.statePlugins ?? 0) === 0 && (look.diskPlugins ?? 0) > 0;
}

export function halfStartMessage(): string {
  return (
    "Vortex started without loading this profile's plugin list and LOOT rules. This happens when it is started with a " +
    "--game or --profile option for the game that is already active. Until it loads them it does not save plugins.txt, " +
    "and a deploy can switch every plugin off. Close Vortex and start it again normally before deploying or changing plugins."
  );
}

let halfStarted: { gameId: string; since: string } | undefined;

/** Set while the current Vortex session is a half-start; the control channel refuses plugin writes then. */
export function vortexHalfStarted(): { gameId: string; since: string } | undefined {
  return halfStarted;
}

function activeGame(state: unknown): string | undefined {
  const s = state as {
    settings?: { profiles?: { activeProfileId?: string } };
    persistent?: { profiles?: Record<string, { gameId?: string }> };
  };
  const id = s?.settings?.profiles?.activeProfileId;
  return id === undefined ? undefined : s?.persistent?.profiles?.[id]?.gameId;
}

function statePlugins(state: unknown): number | undefined {
  const p = (state as { userlist?: { plugins?: unknown } } | undefined)?.userlist?.plugins;
  return Array.isArray(p) ? p.length : undefined;
}

let started = false;
export function startHalfStartGuard(
  api: types.IExtensionApi,
  readDisk?: (gameId: string) => number | undefined,
  checkMs: number = HALF_START_CHECK_MS,
): void {
  if (started) return;
  started = true;
  const disk =
    readDisk ??
    ((gameId: string): number | undefined => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getVortexUserDataPath } = require("../paths/appDataPaths") as typeof import("../paths/appDataPaths");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { readUserlistPluginsFromDisk } = require("../installer/userlistOnDisk") as typeof import("../installer/userlistOnDisk");
        return readUserlistPluginsFromDisk(gameId, getVortexUserDataPath())?.length;
      } catch {
        return undefined;
      }
    });

  setTimeout(() => {
    try {
      const state = api.getState();
      const gameId = activeGame(state);
      if (gameId === undefined) return;
      const look: HalfStartLook = { statePlugins: statePlugins(state), diskPlugins: disk(gameId) };
      if (!isHalfStarted(look)) {
        ehLog("info", "vortex.start.checked", { gameId, ...look });
        return;
      }
      halfStarted = { gameId, since: new Date().toISOString() };
      ehLog("warn", "vortex.half-started", { gameId, ...look });
      api.sendNotification?.({
        id: HALF_START_NOTIFICATION_ID,
        type: "warning",
        title: "Vortex did not finish loading your plugins",
        message: halfStartMessage(),
        displayMS: undefined,
      });
      // Vortex loading the userlist later (a profile activation after all) ends it.
      api.onStateChange?.(["userlist"], () => {
        if (halfStarted === undefined || (statePlugins(api.getState()) ?? 0) === 0) return;
        ehLog("info", "vortex.half-started.cleared", { gameId });
        halfStarted = undefined;
        api.dismissNotification?.(HALF_START_NOTIFICATION_ID);
      });
    } catch (err) {
      ehLog("warn", "vortex.half-started.look-failed", { err });
    }
  }, checkMs);
}
