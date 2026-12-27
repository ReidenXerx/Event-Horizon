/**
 * derryth_love (Ivy rev 47, 2026-12-27): a finished collection record whose
 * file was deleted made Vortex throw away every fresh download of the same
 * revision. Only such records are dropped; mod archives and present files stay.
 */
import { describe, expect, it } from "vitest";

import { findDeadCollectionDownloads, isCollectionDownload } from "./deadCollectionDownloads";

const DL = "C:/Vortex/downloads/fallout4";
const collection = (localPath: string, state = "finished") => ({
  game: ["fallout4"],
  localPath,
  state,
  modInfo: { nexus: { ids: { collectionSlug: "dmt85e", revisionNumber: 47 } } },
});

describe("dead collection download records", () => {
  it("finds the finished collection record whose file is gone, and nothing else", async () => {
    const files = {
      dead: collection("collection_dmt85e_47_2026-12-25T14-15-49Z.zip"),
      present: collection("collection_dmt85e_46_2026-12-20T10-00-00Z.zip"),
      running: collection("collection_dmt85e_48.zip", "started"),
      modArchive: { game: ["fallout4"], localPath: "UFO4P-4598-2-1-5.7z", state: "finished", modInfo: { nexus: { ids: { modId: 4598, fileId: 1 } } } },
    };
    const onDisk = new Set([`${DL}/collection_dmt85e_46_2026-12-20T10-00-00Z.zip`]);
    const dead = await findDeadCollectionDownloads({
      files,
      folderFor: () => DL,
      exists: async (p) => onDisk.has(p.replace(/\\/g, "/")),
    });
    expect(dead).toEqual([{ id: "dead", localPath: "collection_dmt85e_47_2026-12-25T14-15-49Z.zip", gameId: "fallout4" }]);
  });

  it("leaves a record alone when its game's download folder is unknown", async () => {
    const dead = await findDeadCollectionDownloads({
      files: { dead: collection("collection_dmt85e_47.zip") },
      folderFor: () => undefined,
      exists: async () => false,
    });
    expect(dead).toEqual([]);
  });

  it("tells a collection record from a mod archive record", () => {
    expect(isCollectionDownload(collection("x.zip"))).toBe(true);
    expect(isCollectionDownload({ modInfo: { nexus: { ids: { revisionId: 123 } } } })).toBe(true);
    expect(isCollectionDownload({ modInfo: { nexus: { ids: {} } } })).toBe(false);
    expect(
      isCollectionDownload({ modInfo: { nexus: { ids: { collectionSlug: "dmt85e", revisionNumber: 47, fileId: 9 } as never } } }),
    ).toBe(false);
    expect(isCollectionDownload(undefined)).toBe(false);
  });
});
