/**
 * The masters of the user's OWN plugins, for the re-pin (see keepMastersAbove
 * in repinPluginOrder).
 *
 * The state this extension reads (`session.plugins.pluginList`, `loadOrder`)
 * carries no masters: the bundled gamebryo-plugin-management keeps them in its
 * own parse cache and in component props (read from its index.cjs, Vortex
 * 2.7). So they are read here, from the
 * file Vortex lists for each plugin, and only for plugins the collection does
 * not own: those are the ones that can end up above a collection plugin they
 * depend on. A plugin we cannot read is simply absent, and keeps LOOT's slot.
 */
import { ehLog } from "../logging/ehLog";
import { readPluginList } from "../curator/pluginPool";
import { readPluginHeader } from "../manifest/pluginMasters";
import { learnMasterFlags } from "./masterFlagCache";
import type { UserPluginMasters } from "./repinPluginOrder";

const key = (name: string): string => name.trim().toLowerCase();

/**
 * Where the player's rules come from when Vortex's state has none. Defaults
 * to `<Vortex userData>/<gameId>/userlist.yaml`; a test passes its own.
 */
export type DiskUserlistReader = (gameId: string) => ReadonlyArray<{ name: string; after: readonly string[] }> | undefined;

export async function readUserPluginMasters(
  state: unknown,
  curatorNames: readonly string[],
  readDisk?: DiskUserlistReader,
): Promise<UserPluginMasters> {
  // Every caller re-pins or compares right after this: the order needs the
  // header master flags first (mastersFirst, masterFlagCache).
  await learnMasterFlags(state);
  const owned = new Set(curatorNames.map(key));
  const out: Record<string, string[]> = {};
  for (const p of readPluginList(state)) {
    if (p.isNative || owned.has(key(p.name)) || p.filePath === undefined) continue;
    try {
      const read = await readPluginHeader(p.filePath, undefined);
      if (read.kind === "ok" && read.masters.length > 0) out[key(p.name)] = [...read.masters];
    } catch {
      // Unreadable is the same answer as unknown: LOOT's slot stands.
    }
  }
  addPlayerRules(state, owned, out, readDisk);
  await addRuledCollectionMasters(state, owned, out);
  return out;
}

/**
 * When a player's rule moves one of the collection's plugins down, a
 * collection patch for it must follow (repinPluginOrder, keepMastersAbove).
 * So once any collection plugin carries a rule, the collection's plugins'
 * masters are read too. Only then: with no rules, the curator's order is
 * restored whole and its masters are already in order.
 */
async function addRuledCollectionMasters(
  state: unknown,
  owned: ReadonlySet<string>,
  out: Record<string, string[]>,
): Promise<void> {
  if (!Object.keys(out).some((k) => owned.has(k))) return;
  for (const p of readPluginList(state)) {
    if (p.isNative || !owned.has(key(p.name)) || p.filePath === undefined) continue;
    try {
      const read = await readPluginHeader(p.filePath, undefined);
      if (read.kind !== "ok") continue;
      const list = (out[key(p.name)] ??= []);
      for (const m of read.masters) if (!list.some((x) => key(x) === key(m))) list.push(m);
      if (list.length === 0) delete out[key(p.name)];
    } catch {
      // Unreadable: it does not follow, the same answer as before.
    }
  }
}

/**
 * The player's own LOOT "load after" rules, synchronously: what the drift
 * check (loadOrderStatus, ruleMovedPlugins) needs to know which collection
 * plugins a rule has moved on purpose. Same rules the re-pin keeps.
 */
export function readPlayerRules(
  state: unknown,
  curatorNames: readonly string[],
  readDisk?: DiskUserlistReader,
): UserPluginMasters {
  const out: Record<string, string[]> = {};
  addPlayerRules(state, new Set(curatorNames.map(key)), out, readDisk);
  return out;
}

function activeGameOf(state: unknown): string | undefined {
  const s = state as {
    settings?: { profiles?: { activeProfileId?: string } };
    persistent?: { profiles?: Record<string, { gameId?: string }> };
  };
  const id = s?.settings?.profiles?.activeProfileId;
  return id === undefined ? undefined : s?.persistent?.profiles?.[id]?.gameId;
}

const defaultDiskReader: DiskUserlistReader = (gameId) => {
  try {
    // Lazily: the paths module reaches into vortex-api, which a pure caller need not load.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getVortexUserDataPath } = require("../paths/appDataPaths") as typeof import("../paths/appDataPaths");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readUserlistPluginsFromDisk } = require("./userlistOnDisk") as typeof import("./userlistOnDisk");
    return readUserlistPluginsFromDisk(gameId, getVortexUserDataPath());
  } catch {
    return undefined;
  }
};

/** The last source logged, so a drift check on every state change logs one line, not hundreds. */
let lastSourceLogged = "";

/**
 * The player's LOOT plugin entries: Vortex's state, or, when that has none,
 * the userlist.yaml Vortex loads it from (userlistOnDisk.ts: the state was
 * empty for minutes after a Vortex start on alasdairn's PC, 2026-12-04).
 */
function userlistPlugins(state: unknown, readDisk: DiskUserlistReader = defaultDiskReader): unknown[] {
  const fromState = (state as { userlist?: { plugins?: unknown } } | undefined)?.userlist?.plugins;
  if (Array.isArray(fromState) && fromState.length > 0) return fromState;
  const gameId = activeGameOf(state);
  const fromDisk = gameId === undefined ? undefined : readDisk(gameId);
  const source = `${gameId ?? "-"}|${fromDisk === undefined ? "none" : fromDisk.length}`;
  if (source !== lastSourceLogged) {
    lastSourceLogged = source;
    ehLog("info", "loadorder.player-rules.from-disk", {
      gameId,
      why: "Vortex's userlist state is empty",
      entries: fromDisk?.length ?? null,
    });
  }
  return fromDisk === undefined ? [] : [...fromDisk];
}

/**
 * The player's own LOOT "load after" rules (Vortex's `state.userlist`, which
 * the Plugins tab writes and LOOT's Sort honours), for every rule with one of
 * the player's plugins on either side. A rule between two of the collection's
 * own plugins is left out: re-applying the curator's order means that order.
 */
function addPlayerRules(
  state: unknown,
  owned: ReadonlySet<string>,
  out: Record<string, string[]>,
  readDisk?: DiskUserlistReader,
): void {
  const plugins = userlistPlugins(state, readDisk);
  for (const entry of plugins as Array<{ name?: unknown; after?: unknown }>) {
    if (typeof entry?.name !== "string" || !Array.isArray(entry.after)) continue;
    const self = key(entry.name);
    for (const ref of entry.after as unknown[]) {
      const name = typeof ref === "string" ? ref : (ref as { name?: unknown } | undefined)?.name;
      if (typeof name !== "string" || name.trim() === "") continue;
      if (owned.has(self) && owned.has(key(name))) continue;
      const list = (out[self] ??= []);
      if (!list.some((m) => key(m) === key(name))) list.push(name);
    }
  }
}
