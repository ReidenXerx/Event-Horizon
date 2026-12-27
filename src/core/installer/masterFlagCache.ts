/**
 * Which `.esp` plugins carry the master (ESM) flag in their header, for
 * `mastersFirst` in repinPluginOrder.
 *
 * The game loads a header-flagged master named `.esp` with the masters.
 * Judging masters by extension alone put "unofficial fallout 4 patch.esp"
 * (Ivy #4) below every .esm/.esl, so a Restore or an install wrote it after
 * WorkshopFramework.esm. UFO4P's BA2 then won WorkshopParentScript.pex and
 * Workshop Framework said its scripts were overwritten (coffeeblack1977,
 * EH 0.2.157, 2026-12-27).
 *
 * Vortex keeps the flag out of its store (gamebryo-plugin-management holds it
 * in component state), so it is read from each plugin's file, once per file
 * path. The order code is synchronous and reads this cache; the async passes
 * that already read plugin headers before a re-pin (readUserPluginMasters:
 * Doctor, heal, install) fill it first. A plugin not read yet answers
 * `undefined`, and mastersFirst then leaves it where the curator put it.
 */
import { readPluginList } from "../curator/pluginPool";
import { pluginCapabilityFor } from "../manifest/pluginCapability";
import { readPluginHeader } from "../manifest/pluginMasters";

const key = (name: string): string => name.trim().toLowerCase();

const cache = new Map<string, { filePath: string; isMaster: boolean }>();

/** True: ESM-flagged. False: read, and not a master. Undefined: not read. */
export function cachedMasterFlag(name: string): boolean | undefined {
  return cache.get(key(name))?.isMaster;
}

function activeGameId(state: unknown): string | undefined {
  const id = (state as { settings?: { gameMode?: { current?: unknown } } } | undefined)?.settings?.gameMode?.current;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Read the header of every `.esp` Vortex lists that has not been read from
 * the same path yet. `.esm`/`.esl` need no read: they are masters by name.
 */
export async function learnMasterFlags(state: unknown): Promise<void> {
  const gameId = activeGameId(state);
  const capability = gameId === undefined ? undefined : pluginCapabilityFor(gameId);
  if (capability === undefined) return;
  const todo = readPluginList(state).filter(
    (p) => !p.isNative && p.filePath !== undefined && /\.esp$/i.test(p.name.trim()) && cache.get(key(p.name))?.filePath !== p.filePath,
  );
  const worker = async (): Promise<void> => {
    for (let p = todo.shift(); p !== undefined; p = todo.shift()) {
      try {
        const read = await readPluginHeader(p.filePath!, capability);
        if (read.kind === "ok" && read.flags !== undefined) {
          cache.set(key(p.name), { filePath: p.filePath!, isMaster: read.flags.isMaster });
        }
      } catch {
        // Unread stays unknown: mastersFirst leaves it in place.
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
}

/** Tests only. */
export function _setMasterFlagsForTest(flags: Record<string, boolean> | undefined): void {
  cache.clear();
  for (const [name, isMaster] of Object.entries(flags ?? {})) cache.set(key(name), { filePath: `test:${name}`, isMaster });
}
