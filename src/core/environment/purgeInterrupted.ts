/**
 * ──────────────────────────────────────────────────────────────────────
 * The clean-folder purge that never got its deploy back.
 *
 * cloud_16493, Ivy, 2026-12-29: the install gate's purge emptied 104,078
 * deployed files (F4SE's loader and DLL among them), Vortex restarted in the
 * middle of it, a second purge was cancelled, a third ran into another
 * restart. No deploy followed, so the game said "Script extender not found"
 * and nothing in Event Horizon said the folder was half empty.
 *
 * So a purge leaves a marker the moment it starts, and only a deploy of that
 * game clears it. A marker found at startup means the folder may still be
 * missing mods: one warning, with "Deploy now". A purge that fails in front
 * of the player gets the same button in its dialog.
 * ──────────────────────────────────────────────────────────────────────
 */
import * as fsp from "fs/promises";
import * as path from "path";

import type { types } from "@nexusmods/vortex-api";

import { ehLog } from "../logging/ehLog";
import { getEventHorizonDir } from "../paths/appDataPaths";

export const PURGE_INTERRUPTED_NOTIFICATION_ID = "event-horizon-clean-purge-interrupted";
/** After startup, so Vortex's own startup dialogs and profile activation come first. */
export const PURGE_INTERRUPTED_CHECK_MS = 30000;

export type PurgeMarker = {
  gameId: string;
  gameName: string;
  profileId: string;
  packageName: string;
  startedAt: string;
};

function markerFile(): string {
  return getEventHorizonDir("clean-folder-purge.json");
}

/** Pure: is this a marker this code wrote? */
export function parsePurgeMarker(raw: unknown): PurgeMarker | undefined {
  const m = raw as Partial<PurgeMarker> | null | undefined;
  if (m === null || typeof m !== "object") return undefined;
  const ok = ["gameId", "gameName", "profileId", "packageName", "startedAt"].every(
    (k) => typeof (m as Record<string, unknown>)[k] === "string",
  );
  return ok ? (m as PurgeMarker) : undefined;
}

export async function readPurgeMarker(): Promise<PurgeMarker | undefined> {
  try {
    return parsePurgeMarker(JSON.parse(await fsp.readFile(markerFile(), "utf8")));
  } catch {
    return undefined;
  }
}

/** Written right before the purge starts. Never throws: a marker that could not be written costs only the warning. */
export async function markPurgeStarted(marker: PurgeMarker): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(markerFile()), { recursive: true });
    await fsp.writeFile(markerFile(), JSON.stringify(marker, null, 2), "utf8");
    ehLog("info", "clean-folder.purge-marker.set", { ...marker });
  } catch (err) {
    ehLog("warn", "clean-folder.purge-marker.set-failed", { gameId: marker.gameId, err });
  }
}

export async function clearPurgeMarker(reason: string): Promise<void> {
  try {
    await fsp.unlink(markerFile());
    ehLog("info", "clean-folder.purge-marker.cleared", { reason });
  } catch {
    // Absent already: nothing to clear.
  }
}

/** What the player reads, at startup and in the failed-clean dialog. */
export function purgeInterruptedMessage(gameName: string): string {
  return (
    `Event Horizon's clean-folder step purged Vortex's deployment for ${gameName} and no deploy followed, ` +
    "so some or all of your mods are not in the game folder right now (a script extender too, if you use one). " +
    "Deploy now puts them back. Leave Vortex open until it finishes; with many mods it can take several minutes."
  );
}

function gameOfProfile(state: unknown, profileId: string | undefined): string | undefined {
  if (profileId === undefined) return undefined;
  return (state as { persistent?: { profiles?: Record<string, { gameId?: string }> } })?.persistent?.profiles?.[profileId]
    ?.gameId;
}

function activeProfile(state: unknown): string | undefined {
  return (state as { settings?: { profiles?: { activeProfileId?: string } } })?.settings?.profiles?.activeProfileId;
}

/**
 * Pure: does a finished deploy of `profileId` settle this marker? Any deploy
 * of the same game does: the deployment is rebuilt from what is enabled.
 */
export function deploySettles(marker: PurgeMarker, profileId: string | undefined, state: unknown): boolean {
  if (profileId === undefined) return false;
  return profileId === marker.profileId || gameOfProfile(state, profileId) === marker.gameId;
}

/** Deploy the marker's profile and say how it went. */
export async function deployAfterInterruptedPurge(api: types.IExtensionApi, marker: PurgeMarker): Promise<boolean> {
  ehLog("info", "clean-folder.purge-interrupted.deploy", { gameId: marker.gameId, profileId: marker.profileId });
  try {
    const { deployAndWait } = await import("../installer/runInstall");
    await deployAndWait(api, marker.profileId);
    await clearPurgeMarker("deployed from the warning");
    api.dismissNotification?.(PURGE_INTERRUPTED_NOTIFICATION_ID);
    api.sendNotification?.({
      type: "success",
      title: "Event Horizon",
      message: `${marker.gameName}: your mods are deployed again.`,
      displayMS: 8000,
    });
    return true;
  } catch (err) {
    ehLog("warn", "clean-folder.purge-interrupted.deploy-failed", { gameId: marker.gameId, err });
    api.sendNotification?.({
      type: "error",
      title: "Event Horizon: the deploy did not finish",
      message:
        `${err instanceof Error ? err.message : String(err)}. ` +
        `Switch Vortex to ${marker.gameName}'s profile if it is on another, then use Deploy Mods on the Mods tab.`,
    });
    return false;
  }
}

let started = false;
export function startPurgeInterruptedGuard(
  api: types.IExtensionApi,
  checkMs: number = PURGE_INTERRUPTED_CHECK_MS,
): void {
  if (started) return;
  started = true;

  // Any deploy of the game ends it, whoever started the deploy.
  api.events?.on?.("did-deploy", (profileId: string) => {
    void readPurgeMarker().then(async (marker) => {
      if (marker === undefined || !deploySettles(marker, profileId, api.getState())) return;
      await clearPurgeMarker(`did-deploy ${profileId}`);
      api.dismissNotification?.(PURGE_INTERRUPTED_NOTIFICATION_ID);
    });
  });

  const showIfDue = (gameId?: string): void => {
    void readPurgeMarker().then((marker) => {
      if (marker === undefined) return;
      const state = api.getState();
      const activeGame = gameId ?? gameOfProfile(state, activeProfile(state));
      ehLog("warn", "clean-folder.purge-interrupted.found", { ...marker, activeGame });
      // On another game the warning would offer a deploy of the wrong one; it waits for that game.
      if (activeGame !== marker.gameId) return;
      api.sendNotification?.({
        id: PURGE_INTERRUPTED_NOTIFICATION_ID,
        type: "warning",
        title: `${marker.gameName}: mods may not be deployed`,
        message: purgeInterruptedMessage(marker.gameName),
        displayMS: undefined,
        actions: [
          {
            title: "Deploy now",
            action: (dismiss: () => void): void => {
              dismiss();
              void deployAfterInterruptedPurge(api, marker);
            },
          },
        ],
      });
    });
  };

  setTimeout(() => showIfDue(), checkMs);
  // A marker for a game that was not active at startup speaks when that game is.
  api.events?.on?.("gamemode-activated", (gameId: string) => showIfDue(gameId));
}
