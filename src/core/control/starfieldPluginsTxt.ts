/**
 * ──────────────────────────────────────────────────────────────────────
 * Starfield's plugins.txt after a deploy: check it, and repair it once.
 *
 * Vortex's Starfield extension ("Starfield Support for Vortex", 1.10.12)
 * writes plugins.txt with a plain writeFile, and Vortex's load-order system
 * runs two refreshes after a deploy (did-deploy and mods-did-deploy). Both
 * write. Measured 12-28 (Starfield bud, 0.25 s polling): writes come in
 * pairs, a stale list without a just-replaced mod's plugins and then the
 * full list, 0.5-1.0 s apart, ending just before the deploy returns.
 * Whichever lands last wins:
 *   - the stale one -> the mod's plugins are gone from the file;
 *   - both at once  -> the shorter list over the longer one's tail, a
 *                      glued line ("usablefixtures.esmaidanimations.esm").
 *
 * Owner poll 12-28: report it, and repair it. The repair goes through
 * Vortex's own load order (setFBLoadOrder), so the extension writes the file
 * itself; Event Horizon never writes plugins.txt.
 * ──────────────────────────────────────────────────────────────────────
 */

import * as fs from "fs";
import * as path from "path";
import { actions, selectors, util } from "@nexusmods/vortex-api";
import type { types } from "@nexusmods/vortex-api";
import { ehLog } from "../logging/ehLog";

export const STARFIELD = "starfield";

const PLUGIN_EXT = /\.(esm|esp|esl)$/i;
/** A plugin extension followed by more name: two names run together. */
const GLUED = /\.(esm|esp|esl)./i;

/** The extension never writes these (its NATIVE_PLUGINS + NATIVE_MID_PLUGINS). */
const NATIVE = new Set([
  "starfield.esm",
  "constellation.esm",
  "oldmars.esm",
  "shatteredspace.esm",
  "blueprintships-starfield.esm",
  "blueprintships-sfbgs050.esm",
  "sfbgs003.esm",
  "sfbgs004.esm",
  "sfbgs005.esm",
  "sfbgs006.esm",
  "sfbgs007.esm",
  "sfbgs008.esm",
  "sfbgs00d.esm",
  "sfbgs047.esm",
  "sfbgs050.esm",
]);

export type ListedPlugin = { name: string; enabled: boolean };

/** Plugin lines in file order, names lowercased; comments and blank lines skipped. */
export function parsePluginsTxt(text: string): ListedPlugin[] {
  const out: ListedPlugin[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const enabled = line.startsWith("*");
    const name = (enabled ? line.slice(1) : line).trim().toLowerCase();
    if (name.length > 0) out.push({ name, enabled });
  }
  return out;
}

export type PluginsTxtProblems = {
  /** Plugins of enabled mods, present in Data, that the file does not list at all. */
  missing: string[];
  /** Lines holding two names run together. */
  glued: string[];
  /** Names listed more than once (the extra lines). */
  duplicates: string[];
};

export function hasProblems(p: PluginsTxtProblems): boolean {
  return p.missing.length + p.glued.length + p.duplicates.length > 0;
}

/**
 * What is wrong with `listed`. `expected` = lowercased plugin names that
 * enabled mods put in Data; `inData` = lowercased plugin names in Data.
 */
export function findProblems(
  listed: readonly ListedPlugin[],
  expected: ReadonlySet<string>,
  inData: ReadonlySet<string>,
): PluginsTxtProblems {
  const seen = new Set<string>();
  const glued: string[] = [];
  const duplicates: string[] = [];
  for (const { name } of listed) {
    if (!inData.has(name) && GLUED.test(name)) {
      glued.push(name);
      continue;
    }
    if (seen.has(name)) duplicates.push(name);
    seen.add(name);
  }
  const missing = [...expected].filter((n) => !seen.has(n)).sort();
  return { missing, glued, duplicates };
}

/**
 * The list as it should be: glued lines and repeats dropped, each missing
 * plugin put back after the plugin it followed in `before` (the file as it
 * was when the deploy started), ticked as it was there; a plugin `before`
 * never listed goes to the end, ticked.
 */
export function repairList(
  listed: readonly ListedPlugin[],
  before: readonly ListedPlugin[],
  problems: PluginsTxtProblems,
): ListedPlugin[] {
  const glued = new Set(problems.glued);
  const out: ListedPlugin[] = [];
  const have = new Set<string>();
  for (const p of listed) {
    if (glued.has(p.name) || have.has(p.name)) continue;
    out.push({ ...p });
    have.add(p.name);
  }
  const beforeIdx = new Map(before.map((p, i) => [p.name, i]));
  // Put them back in their old order, so a run of missing plugins keeps its sequence.
  const missing = [...problems.missing].sort(
    (a, b) => (beforeIdx.get(a) ?? Number.MAX_SAFE_INTEGER) - (beforeIdx.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
  for (const name of missing) {
    if (have.has(name)) continue;
    const at = beforeIdx.get(name);
    const enabled = at !== undefined ? before[at]!.enabled : true;
    let insertAt = out.length;
    if (at !== undefined) {
      insertAt = 0;
      for (let i = at - 1; i >= 0; i--) {
        const prev = out.findIndex((p) => p.name === before[i]!.name);
        if (prev !== -1) {
          insertAt = prev + 1;
          break;
        }
      }
    }
    out.splice(insertAt, 0, { name, enabled });
    have.add(name);
  }
  return out;
}

export type LoEntry = { id: string; name?: string; enabled: boolean; modId?: string; [k: string]: unknown };

/**
 * Vortex's load order for the repaired list: entries Vortex already holds
 * keep their fields (id, modId, locked...), only `enabled` and the order
 * change. Natives stay first; entries the file does not carry (blueprint
 * plugins, which the extension never writes) stay after, as they were.
 */
export function toLoadOrder(
  stored: readonly LoEntry[],
  repaired: readonly ListedPlugin[],
  owner: (name: string) => string | undefined,
): LoEntry[] {
  const byName = new Map<string, LoEntry>();
  for (const e of stored) byName.set(String(e.name ?? e.id).toLowerCase(), e);
  const wanted = new Set(repaired.map((p) => p.name));
  const natives = stored.filter((e) => NATIVE.has(String(e.name ?? e.id).toLowerCase()));
  const middle = repaired
    .filter((p) => !NATIVE.has(p.name))
    .map((p): LoEntry => {
      const known = byName.get(p.name);
      if (known !== undefined) return { ...known, enabled: p.enabled };
      const modId = owner(p.name);
      return { id: p.name, name: p.name, enabled: p.enabled, ...(modId !== undefined ? { modId } : {}) };
    });
  const rest = stored.filter((e) => {
    const n = String(e.name ?? e.id).toLowerCase();
    return !NATIVE.has(n) && !wanted.has(n);
  });
  return [...natives, ...middle, ...rest];
}

/** Vortex's own test for "would this dispatch write?" (load-order diffLoadOrder: ids + enabled by index). */
export function sameLoadOrder(a: readonly LoEntry[], b: readonly LoEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => e.id === b[i]!.id && e.enabled === b[i]!.enabled);
}

// ── IO ────────────────────────────────────────────────────────────────

function pluginsTxtPath(): string {
  let local: string | undefined;
  try {
    local = (util as unknown as { getVortexPath?: (k: string) => string }).getVortexPath?.("localAppData");
  } catch {
    local = undefined;
  }
  return path.join(local ?? process.env["LOCALAPPDATA"] ?? "", "Starfield", "plugins.txt");
}

function readListed(file: string): { listed: ListedPlugin[]; mtimeMs: number } | undefined {
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    return { listed: parsePluginsTxt(fs.readFileSync(file, "latin1")), mtimeMs };
  } catch {
    return undefined;
  }
}

/** The file as it stands, for `checkStarfieldPluginsTxt` to put missing plugins back where they were. */
export function snapshotStarfieldPluginsTxt(gameId: string): ListedPlugin[] | undefined {
  if (gameId !== STARFIELD) return undefined;
  return readListed(pluginsTxtPath())?.listed;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until the file's mtime holds still for `quietMs` (at most `capMs`). */
async function settled(file: string, quietMs: number, capMs: number): Promise<void> {
  let last = readListed(file)?.mtimeMs;
  let quietSince = Date.now();
  const start = Date.now();
  while (Date.now() - start < capMs) {
    await sleep(100);
    const now = readListed(file)?.mtimeMs;
    if (now !== last) {
      last = now;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= quietMs) {
      return;
    }
  }
}

/** Waits for the file's mtime to move past `since` (at most `capMs`); true when it did. */
async function written(file: string, since: number | undefined, capMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < capMs) {
    await sleep(100);
    const now = readListed(file)?.mtimeMs;
    if (now !== undefined && now !== since) return true;
  }
  return false;
}

type ModRec = { id: string; type?: string; installationPath?: string };

function topPlugins(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => PLUGIN_EXT.test(f));
  } catch {
    return [];
  }
}

/** Lowercased plugin name -> the enabled mod that puts it in Data. */
function enabledModPlugins(api: types.IExtensionApi, profileId: string, gameId: string): Map<string, string> {
  const state = api.getState() as {
    persistent?: {
      mods?: Record<string, Record<string, ModRec>>;
      profiles?: Record<string, { modState?: Record<string, { enabled?: boolean }> }>;
    };
  };
  const root = (selectors as unknown as { installPathForGame?: (s: unknown, g: string) => string }).installPathForGame?.(
    api.getState(),
    gameId,
  );
  const out = new Map<string, string>();
  if (root === undefined) return out;
  const pool = state.persistent?.mods?.[gameId] ?? {};
  const modState = state.persistent?.profiles?.[profileId]?.modState ?? {};
  for (const [id, mod] of Object.entries(pool)) {
    if (modState[id]?.enabled !== true || mod.installationPath === undefined) continue;
    const dir = path.join(root, mod.installationPath);
    // A Data-folder mod carries its plugins at its root; a game-root mod under Data/.
    let names = topPlugins(dir);
    if (names.length === 0) {
      const data = (() => {
        try {
          return fs.readdirSync(dir).find((f) => f.toLowerCase() === "data");
        } catch {
          return undefined;
        }
      })();
      if (data !== undefined) names = topPlugins(path.join(dir, data));
    }
    for (const n of names) out.set(n.toLowerCase(), id);
  }
  return out;
}

async function blueprints(api: types.IExtensionApi, dataDir: string, names: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const isBlueprint = (api.ext as Record<string, unknown> | undefined)?.["isBlueprintPlugin"];
  if (typeof isBlueprint !== "function") return out;
  for (const n of names) {
    try {
      if (await (isBlueprint as (p: string) => Promise<boolean>)(path.join(dataDir, n))) out.add(n.toLowerCase());
    } catch {
      /* a plugin it cannot read stays a normal plugin */
    }
  }
  return out;
}

export type StarfieldPluginsTxtReport = {
  file: string;
  problems: PluginsTxtProblems;
  repaired?: { written: boolean; problemsAfter: PluginsTxtProblems };
  skipped?: string;
};

/**
 * After a Starfield deploy: wait for the extension's writes to stop, check
 * the file, and when it is broken hand Vortex the repaired order once, so the
 * extension writes it again. Returns undefined for any other game.
 */
export async function checkStarfieldPluginsTxt(
  api: types.IExtensionApi,
  gameId: string,
  profileId: string,
  gamePath: string | undefined,
  before: readonly ListedPlugin[] | undefined,
): Promise<StarfieldPluginsTxtReport | undefined> {
  if (gameId !== STARFIELD) return undefined;
  const file = pluginsTxtPath();
  const none: PluginsTxtProblems = { missing: [], glued: [], duplicates: [] };
  if (gamePath === undefined) return { file, problems: none, skipped: "Starfield's folder is unknown" };
  const dataDir = path.join(gamePath, "Data");
  await settled(file, 2000, 20000);

  const inspect = async (): Promise<{ listed: ListedPlugin[]; mtimeMs: number; problems: PluginsTxtProblems } | undefined> => {
    const read = readListed(file);
    if (read === undefined) return undefined;
    const dataNames = topPlugins(dataDir);
    const inData = new Set(dataNames.map((n) => n.toLowerCase()));
    const owners = enabledModPlugins(api, profileId, gameId);
    const candidates = [...owners.keys()].filter((n) => inData.has(n) && !NATIVE.has(n));
    // The extension never writes blueprint plugins, so only an unlisted one needs that (header-reading) test.
    const listedNames = new Set(read.listed.map((p) => p.name));
    const unlisted = new Set(candidates.filter((n) => !listedNames.has(n)));
    const bp = await blueprints(api, dataDir, dataNames.filter((n) => unlisted.has(n.toLowerCase())));
    const expected = new Set(candidates.filter((n) => !bp.has(n)));
    return { ...read, problems: findProblems(read.listed, expected, inData) };
  };

  const first = await inspect();
  if (first === undefined) return { file, problems: none, skipped: "plugins.txt could not be read" };
  if (!hasProblems(first.problems)) return { file, problems: first.problems };
  ehLog("warn", "starfield.plugins-txt.damaged", { ...first.problems });

  const stored = (api.getState() as { persistent?: { loadOrder?: Record<string, unknown> } }).persistent?.loadOrder?.[
    profileId
  ];
  if (!Array.isArray(stored) || stored.length === 0) {
    return { file, problems: first.problems, skipped: "Vortex does not manage Starfield's load order for this profile" };
  }
  const owners = enabledModPlugins(api, profileId, gameId);
  const repaired = repairList(first.listed, before ?? [], first.problems);
  const target = toLoadOrder(stored as LoEntry[], repaired, (n) => owners.get(n));
  const dispatch = (lo: LoEntry[]): void => {
    const set = (actions as unknown as { setFBLoadOrder: (p: string, lo: unknown) => { type: string; payload?: unknown } }).setFBLoadOrder;
    api.store?.dispatch(set(profileId, lo));
  };

  let wrote = true;
  if (sameLoadOrder(stored as LoEntry[], target)) {
    // Vortex already holds this order and writes only on a change: step
    // through a one-entry-shorter order first, one write at a time.
    const last = target.length - 1;
    dispatch(target.slice(0, last));
    wrote = await written(file, first.mtimeMs, 15000);
    await settled(file, 1000, 10000);
  }
  const mid = readListed(file)?.mtimeMs;
  dispatch(target);
  wrote = wrote && (await written(file, mid, 15000));
  await settled(file, 2000, 20000);
  const after = await inspect();
  const problemsAfter = after?.problems ?? first.problems;
  ehLog(hasProblems(problemsAfter) ? "warn" : "info", "starfield.plugins-txt.repair", {
    written: wrote,
    before: first.problems,
    after: problemsAfter,
  });
  return { file, problems: first.problems, repaired: { written: wrote, problemsAfter } };
}
