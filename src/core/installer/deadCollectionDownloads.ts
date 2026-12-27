/**
 * ──────────────────────────────────────────────────────────────────────
 * Collection download records whose file is gone.
 *
 * derryth_love (Ivy rev 47, 2026-12-27): every "Add to Vortex" ended in
 * "Download file not accessible for installation: ENOENT ... stat
 * collection_dmt85e_47_2026-12-25T14-15-49Z.zip". Nexus names a revision's
 * file after the revision (that timestamp is rev 47's, not the download's),
 * so every fresh download of it lands on the same name. Vortex's
 * DownloadManager #completeDownload (verified in the deployed bundle) sees
 * another record already owning that name and, unless the download was
 * started with redownload "always", DELETES THE FRESH FILE, logs "download
 * duplicates a tracked archive, reusing it" and installs the old record —
 * without checking that the old record's file still exists. The player had
 * deleted it, so the install could never start, and EH never got the file.
 *
 * Dropping such a record loses nothing: its file is already gone, and the
 * record is removed with removeDownloadSilent, the action Vortex itself uses
 * to discard a dead download. Only COLLECTION records (nexus ids carry a
 * collection slug or revision) that are finished and whose file is absent
 * are touched; mod archive records are left alone, because a mod's
 * archiveId keeps pointing at them for archive recovery. No file is deleted.
 * ──────────────────────────────────────────────────────────────────────
 */

import * as fsp from "fs/promises";
import * as path from "path";

import { actions, selectors, type types } from "@nexusmods/vortex-api";

import { ehLog } from "../logging/ehLog";

export type CollectionDownloadRecord = {
  game?: string[] | string;
  localPath?: string;
  state?: string;
  modInfo?: { nexus?: { ids?: { collectionSlug?: unknown; collectionId?: unknown; revisionId?: unknown; revisionNumber?: unknown } } };
};

export function isCollectionDownload(record: CollectionDownloadRecord | undefined): boolean {
  const ids = record?.modInfo?.nexus?.ids;
  if (ids === undefined) return false;
  // A mod file fetched as part of a collection names its own file; never take one for the collection's package.
  if ((ids as { fileId?: unknown }).fileId !== undefined) return false;
  return (
    (typeof ids.collectionSlug === "string" && ids.collectionSlug !== "") ||
    ids.revisionId !== undefined ||
    ids.revisionNumber !== undefined
  );
}

const firstGame = (game: string[] | string | undefined): string | undefined =>
  Array.isArray(game) ? game[0] : typeof game === "string" && game !== "" ? game : undefined;

/** Finished collection records whose file is not in their game's download folder. */
export async function findDeadCollectionDownloads(input: {
  files: Readonly<Record<string, CollectionDownloadRecord | undefined>>;
  folderFor: (gameId: string) => string | undefined;
  exists: (filePath: string) => Promise<boolean>;
}): Promise<Array<{ id: string; localPath: string; gameId: string }>> {
  const dead: Array<{ id: string; localPath: string; gameId: string }> = [];
  for (const [id, record] of Object.entries(input.files)) {
    if (record === undefined || record.state !== "finished" || !isCollectionDownload(record)) continue;
    const localPath = record.localPath;
    const gameId = firstGame(record.game);
    if (typeof localPath !== "string" || localPath === "" || gameId === undefined) continue;
    const folder = input.folderFor(gameId);
    if (folder === undefined || folder === "") continue;
    if (!(await input.exists(path.join(folder, localPath)))) dead.push({ id, localPath, gameId });
  }
  return dead;
}

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fsp.stat(filePath);
    return true;
  } catch (err) {
    // Anything but "not there" (a locked file, a denied folder) is not proof the file is gone.
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
};

/** Drop dead collection download records from Vortex's store. Returns how many. */
export async function dropDeadCollectionDownloads(api: types.IExtensionApi, trigger: string): Promise<number> {
  try {
    const state = api.getState();
    const files = ((state as unknown as { persistent?: { downloads?: { files?: Record<string, CollectionDownloadRecord> } } })
      .persistent?.downloads?.files ?? {}) as Record<string, CollectionDownloadRecord>;
    const dead = await findDeadCollectionDownloads({
      files,
      folderFor: (gameId) => {
        try {
          return selectors.downloadPathForGame(state, gameId);
        } catch {
          return undefined;
        }
      },
      exists: fileExists,
    });
    for (const d of dead) api.store?.dispatch(actions.removeDownloadSilent(d.id) as never);
    if (dead.length > 0) {
      ehLog("info", "downloads.dead-collection-records-dropped", {
        trigger,
        records: dead.map((d) => ({ id: d.id, file: d.localPath, game: d.gameId })),
        why: "file gone; Vortex would delete a fresh download of the same name and install this record instead",
      });
    }
    return dead.length;
  } catch (err) {
    ehLog("warn", "downloads.dead-collection-records-failed", { trigger, err });
    return 0;
  }
}

/** At start, and whenever a collection download starts (well before it finishes and Vortex picks the owner). */
export function watchDeadCollectionDownloads(api: types.IExtensionApi): void {
  void dropDeadCollectionDownloads(api, "startup");
  api.events.on("start-download", (_urls: unknown, modInfo: unknown) => {
    const record = { modInfo } as CollectionDownloadRecord;
    if (isCollectionDownload(record)) void dropDeadCollectionDownloads(api, "collection-download-start");
  });
}
