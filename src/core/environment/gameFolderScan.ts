/**
 * ──────────────────────────────────────────────────────────────────────
 * Is this game folder a clean game?
 *
 * Testers arrive with game folders that have lived: a previous collection's
 * leftovers, mods copied in by hand, whatever Vortex left behind after a purge.
 * Any of it can collide with what the collection installs, and none of it shows
 * up in Vortex, so the result is a setup nobody can reproduce or diagnose.
 *
 * ─── WHAT COUNTS (the curator's call) ──────────────────────────────────
 * Only files the game can LOAD: everything under `Data`, and native code
 * (`.dll`, `.asi`) sitting in the game root, where the process picks it up by
 * search order or through an ASI loader. Executables, screenshots, shortcuts
 * and GOG's uninstaller beside the game are never read by the game and are
 * left alone — moving the uninstaller would break the store, and reporting it
 * would teach people to ignore the report.
 *
 * ─── WHAT A FILE IS ALLOWED TO BE ──────────────────────────────────────
 * Every allowance comes from a record something else wrote, never from a list
 * typed in here:
 *   - vanilla   — the store's own install record (storeFileLists.ts)
 *   - deployed  — Vortex's deployment manifests (`vortex.deployment*.json`)
 *   - creation  — Creation Club content the game itself lists: `<Game>.ccc`
 *                 in the game root, and `ContentCatalog.txt` beside plugins.txt
 *   - declared  — the collection's own declared prerequisites
 *   - vortex    — Vortex's bookkeeping files
 *   - volatile  — logs and OS metadata (volatileFiles.ts)
 * What is left is `unmanaged`.
 *
 * ─── WHEN THE ANSWER IS "UNKNOWN" ──────────────────────────────────────
 * Never "everything is foreign". Without a trustworthy vanilla list,
 * `Fallout4 - Textures1.ba2` is indistinguishable from a mod, and a check that
 * offers to move the game's own archives aside is worse than no check. So the
 * list is `unknown` — and nothing is purged or moved — when:
 *   - no store record exists (Epic, Xbox, a GOG folder with neither Galaxy's
 *     list nor a hash database for every product),
 *   - a record is partial (a Steam depot manifest missing, a GOG section whose
 *     entry count disagrees with its own counter, a Steam app mid-update),
 *   - the record does not list the game's own executable (it is some other
 *     app's record), or
 *   - part of the load surface could not be seen: an unreadable folder, an
 *     unreadable Vortex manifest, or a folder that is a link to somewhere else.
 * ──────────────────────────────────────────────────────────────────────
 */

import * as fsp from "fs/promises";
import * as path from "path";

import { ehLog } from "../logging/ehLog";
import { segmentsOf, toPosix } from "../paths";
import { scriptExtenderLoaders } from "../manifest/externalDependencies";
import { listZipEntries, readZipEntry } from "../manifest/readZip";
import { isPlayerSettingsFile, isVolatileFile } from "../volatileFiles";
import { rootDllOwnership } from "./binaryImports";
import {
  parseAppManifest,
  parseDepotManifest,
  parseGogFileList,
  parseGogHashdb,
  type SteamAppManifest,
  type StoreFile,
} from "./storeFileLists";

/** One file, relative to the game root with "/" separators, original case. */
export type FolderEntry = { path: string; size: number; mtimeMs: number };

export type VanillaList =
  | {
      kind: "known";
      source: "gog" | "steam";
      /** Which record, in words — goes into the log and the snapshot. */
      detail: string;
      files: StoreFile[];
      /** Lower-case root file-name prefixes the store owns (`goggame-<id>.`). */
      ownedRootPrefixes: string[];
    }
  | { kind: "unknown"; reason: string };

export type CreationAllowlist = {
  /** Lower-case file names allowed directly under Data. */
  names: ReadonlySet<string>;
  /** Lower-case plugin stems whose `<stem>.ba2` / `<stem> - *.ba2` archives are allowed. */
  stems: ReadonlySet<string>;
  /**
   * Lower-case file names `ContentCatalog.txt` lists: the game's Creations menu downloads and UPDATES these
   * itself, so one can differ from the store's copy of the same name and still be the game's own file
   * (derryth_love, 2026-12-27: ccotmfo4001-remnants.esl "differed" after a Steam verify AND a clean reinstall,
   * because the game put Bethesda's newer copy back on start).
   */
  updatedInGame?: ReadonlySet<string>;
};

export type FileClass =
  | "deployed"
  | "vanilla"
  | "vortex"
  | "declared"
  | "creation"
  | "tool"
  | "not-loaded"
  | "volatile"
  | "unmanaged";

export type GameFolderReport = {
  vanilla:
    | { kind: "known"; source: "gog" | "steam"; detail: string; files: number }
    | { kind: "unknown"; reason: string };
  counts: Record<FileClass, number>;
  /** Sorted by path. Always empty when the vanilla list is unknown. */
  unmanaged: FolderEntry[];
  /** Store-recorded game files that are not on disk. */
  vanillaMissing: string[];
  /** Store-recorded game files whose size differs from the record. */
  vanillaSizeMismatch: Array<{ path: string; expected: number; actual: number }>;
};

const ROOT_NATIVE_CODE = /\.(dll|asi)$/i;
const VORTEX_MANIFEST = /^vortex\.deployment(\..+)?\.json$/i;
/** Vortex writes manifests atomically through a temp file; a crash leaves it behind. */
const VORTEX_MANIFEST_TEMP = /^vortex\.deployment(\..+)?\.json\..+\.tmp$/i;
const VORTEX_MARKER = "__folder_managed_by_vortex";
const VORTEX_BACKUP_SUFFIX = ".vortex_backup";
const ARCHIVE = /\.(ba2|bsa)$/i;
/** Steam's `StateFlags` for "fully installed". Anything else is mid-update or broken. */
const STEAM_FULLY_INSTALLED = "4";

const byPath = (a: FolderEntry, b: FolderEntry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Would the game load this file? See the module docblock. */
export function isOnLoadSurface(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.startsWith("data/")) return true;
  if (lower.includes("/")) return false;
  return ROOT_NATIVE_CODE.test(lower);
}

export function isVortexArtifact(relPath: string): boolean {
  const name = (relPath.split("/").pop() ?? "").toLowerCase();
  return (
    name === VORTEX_MARKER ||
    VORTEX_MANIFEST.test(name) ||
    VORTEX_MANIFEST_TEMP.test(name) ||
    name.endsWith(VORTEX_BACKUP_SUFFIX)
  );
}

function isCreation(lower: string, creations: CreationAllowlist): boolean {
  if (!lower.startsWith("data/")) return false;
  const name = lower.slice(5);
  if (name.includes("/")) return false;
  if (creations.names.has(name)) return true;
  if (!ARCHIVE.test(name)) return false;
  const stem = name.replace(ARCHIVE, "");
  if (creations.stems.has(stem)) return true;
  const dash = stem.indexOf(" - ");
  return dash > 0 && creations.stems.has(stem.slice(0, dash));
}

export function classifyGameFolder(input: {
  entries: readonly FolderEntry[];
  vanilla: VanillaList;
  deployed: ReadonlySet<string>;
  creations: CreationAllowlist;
  declared: ReadonlySet<string>;
  /** Lower-case root DLL names that belong to a tool beside the game (binaryImports.rootDllOwnership). */
  toolOwned?: ReadonlySet<string>;
  /**
   * An update of the collection already installed: MCM's player settings and
   * keybinds stay where they are (owner poll, 2026-10-06). Another collection
   * still gets them offered for cleaning.
   */
  keepPlayerSettings?: boolean;
  /**
   * Lower-case prefixes ending in "/", relative to the game root, of folders
   * the collection's mods write while the game runs (generatedFolderPrefixes).
   */
  generatedFolders?: readonly string[];
}): GameFolderReport {
  const { entries, vanilla, deployed, creations, declared, toolOwned } = input;
  const generated = input.generatedFolders ?? [];
  const counts: Record<FileClass, number> = {
    deployed: 0,
    vanilla: 0,
    vortex: 0,
    declared: 0,
    creation: 0,
    tool: 0,
    "not-loaded": 0,
    volatile: 0,
    unmanaged: 0,
  };

  const vanillaByKey = new Map<string, StoreFile>();
  if (vanilla.kind === "known") {
    for (const f of vanilla.files) vanillaByKey.set(f.path.toLowerCase(), f);
  }
  const ownedPrefixes = vanilla.kind === "known" ? vanilla.ownedRootPrefixes : [];

  const present = new Map<string, FolderEntry>();
  const unmanaged: FolderEntry[] = [];
  for (const entry of entries) {
    const lower = entry.path.toLowerCase();
    present.set(lower, entry);
    let cls: FileClass;
    if (deployed.has(lower)) cls = "deployed";
    else if (vanillaByKey.has(lower)) cls = "vanilla";
    else if (!lower.includes("/") && ownedPrefixes.some((p) => lower.startsWith(p))) cls = "vanilla";
    else if (isVortexArtifact(lower)) cls = "vortex";
    else if (declared.has(lower)) cls = "declared";
    else if (isCreation(lower, creations)) cls = "creation";
    else if (!lower.includes("/") && toolOwned?.has(lower) === true) cls = "tool";
    else if (!isOnLoadSurface(lower)) cls = "not-loaded";
    else if (generated.some((p) => lower.startsWith(p))) cls = "volatile";
    else if (isPlayerSettingsFile(lower)) cls = input.keepPlayerSettings === true ? "volatile" : "unmanaged";
    else if (isVolatileFile(lower)) cls = "volatile";
    else cls = "unmanaged";

    if (cls === "unmanaged" && vanilla.kind !== "known") {
      // Cannot tell the game's own archives from a mod's. Say nothing rather
      // than something wrong — the report carries the reason instead.
      continue;
    }
    counts[cls] += 1;
    if (cls === "unmanaged") unmanaged.push(entry);
  }

  const vanillaMissing: string[] = [];
  const vanillaSizeMismatch: GameFolderReport["vanillaSizeMismatch"] = [];
  if (vanilla.kind === "known") {
    for (const [key, file] of vanillaByKey) {
      const found = present.get(key);
      if (found === undefined) {
        if (file.required) vanillaMissing.push(file.path);
        continue;
      }
      // A file Vortex deployed over the game's own is a mod's by definition.
      if (deployed.has(key)) continue;
      // The game's Creations menu keeps its own newer copy of this file; the store's record is older.
      if (key.startsWith("data/") && creations.updatedInGame?.has(key.slice(5)) === true) continue;
      if (file.size !== undefined && found.size !== file.size) {
        vanillaSizeMismatch.push({ path: found.path, expected: file.size, actual: found.size });
      }
    }
  }

  unmanaged.sort((a, b) => a.path.localeCompare(b.path));
  vanillaMissing.sort((a, b) => a.localeCompare(b));
  vanillaSizeMismatch.sort((a, b) => a.path.localeCompare(b.path));

  return {
    vanilla:
      vanilla.kind === "known"
        ? { kind: "known", source: vanilla.source, detail: vanilla.detail, files: vanilla.files.length }
        : { kind: "unknown", reason: vanilla.reason },
    counts,
    unmanaged,
    vanillaMissing,
    vanillaSizeMismatch,
  };
}

/**
 * Unmanaged files folded into the folders a person would recognise:
 * `Data/F4SE — 305 files`, not 305 lines.
 */
export function groupEntries(
  entries: readonly FolderEntry[],
): Array<{ group: string; files: number; bytes: number }> {
  const groups = new Map<string, { group: string; files: number; bytes: number }>();
  for (const e of entries) {
    const parts = e.path.split("/");
    const group =
      parts.length > 2 && parts[0]!.toLowerCase() === "data"
        ? `${parts[0]}/${parts[1]}`
        : e.path;
    const key = group.toLowerCase();
    const g = groups.get(key) ?? { group, files: 0, bytes: 0 };
    g.files += 1;
    g.bytes += e.size;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.files - a.files || a.group.localeCompare(b.group));
}

// ── IO ───────────────────────────────────────────────────────────────────

export type WalkResult = {
  entries: FolderEntry[];
  unreadable: string[];
  /**
   * Folders that are links (symlinks, junctions) to somewhere else. Not walked
   * and not moved: following them could reach — and quarantine — files outside
   * the game folder, and moving one would move the link, not what it holds.
   */
  linkedDirs: string[];
};

/**
 * Every file under `root`, relative, "/"-separated.
 *
 * `loadSurfaceOnly` walks `Data` and the root's own files and skips every other
 * root sub-folder — which is also what keeps Event Horizon's quarantine folder,
 * a root sub-folder, out of its own scan.
 */
export async function walkFolder(
  root: string,
  options: { loadSurfaceOnly: boolean; signal?: AbortSignal },
): Promise<WalkResult> {
  const entries: FolderEntry[] = [];
  const unreadable: string[] = [];
  const linkedDirs: string[] = [];
  const stack: string[] = [""];
  while (stack.length > 0) {
    if (options.signal?.aborted) throw new Error("Scan cancelled");
    const rel = stack.pop()!;
    let dirents: import("fs").Dirent[];
    try {
      dirents = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
    } catch (err) {
      unreadable.push(rel === "" ? "." : rel);
      ehLog("warn", "environment.walk.unreadable", { root, dir: rel, error: String(err) });
      continue;
    }
    for (const d of dirents) {
      const childRel = rel === "" ? d.name : `${rel}/${d.name}`;
      const skippedRootFolder = options.loadSurfaceOnly && rel === "" && d.name.toLowerCase() !== "data";
      if (d.isDirectory()) {
        if (!skippedRootFolder) stack.push(childRel);
        continue;
      }
      if (d.isSymbolicLink()) {
        let target: import("fs").Stats | undefined;
        try {
          target = await fsp.stat(path.join(root, childRel));
        } catch {
          target = undefined;
        }
        if (target?.isDirectory() === true) {
          if (!skippedRootFolder) {
            linkedDirs.push(childRel);
            ehLog("warn", "environment.walk.linked-folder", { root, dir: childRel });
          }
          continue;
        }
      } else if (!d.isFile()) {
        continue;
      }
      try {
        const st = await fsp.lstat(path.join(root, childRel));
        entries.push({ path: childRel, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      } catch (err) {
        unreadable.push(childRel);
        ehLog("warn", "environment.walk.stat-failed", { root, file: childRel, error: String(err) });
      }
    }
  }
  // Plain code-unit order: a locale-aware sort of 700k paths froze the renderer for seconds.
  entries.sort(byPath);
  return { entries, unreadable, linkedDirs };
}

export type DeploymentManifestSummary = {
  /** Relative to the game root. */
  file: string;
  targetPath?: string;
  deploymentMethod?: string;
  files: number;
};

/**
 * What Vortex has linked into the game folder, from its own manifests.
 *
 * Read from DISK rather than through Vortex's API on purpose: after a purge the
 * files on disk are the truth, and a manifest Vortex no longer knows about still
 * describes files that are there.
 *
 * `files[].relPath` is relative to the manifest's `targetPath`, which for the
 * default mod type is `Data` and for `dinput` is the game root — so it is
 * resolved per manifest rather than assumed.
 */
export async function readDeployedFiles(
  gameDir: string,
  entries: readonly FolderEntry[],
): Promise<{ deployed: Set<string>; manifests: DeploymentManifestSummary[]; unreadable: string[] }> {
  const deployed = new Set<string>();
  const manifests: DeploymentManifestSummary[] = [];
  const unreadable: string[] = [];
  for (const entry of entries) {
    const name = entry.path.split("/").pop() ?? "";
    if (!VORTEX_MANIFEST.test(name)) continue;
    const full = path.join(gameDir, entry.path);
    try {
      const json = JSON.parse(await fsp.readFile(full, "utf8")) as {
        targetPath?: unknown;
        deploymentMethod?: unknown;
        files?: Array<{ relPath?: unknown }>;
      };
      const manifestDir = path.dirname(full);
      const target = typeof json.targetPath === "string" && json.targetPath.length > 0 ? json.targetPath : manifestDir;
      let base = path.relative(gameDir, target);
      if (base.startsWith("..") || path.isAbsolute(base)) base = path.relative(gameDir, manifestDir);
      const basePosix = toPosix(base).replace(/^\.$/, "");
      const files = Array.isArray(json.files) ? json.files : [];
      for (const f of files) {
        if (typeof f.relPath !== "string") continue;
        const rel = segmentsOf(f.relPath).join("/");
        deployed.add((basePosix === "" ? rel : `${basePosix}/${rel}`).toLowerCase());
      }
      manifests.push({
        file: entry.path,
        ...(typeof json.targetPath === "string" ? { targetPath: json.targetPath } : {}),
        ...(typeof json.deploymentMethod === "string" ? { deploymentMethod: json.deploymentMethod } : {}),
        files: files.length,
      });
    } catch (err) {
      unreadable.push(entry.path);
      ehLog("warn", "environment.deployment-manifest.unreadable", { file: entry.path, error: String(err) });
    }
  }
  return { deployed, manifests, unreadable };
}

const unknown = (reason: string): VanillaList => ({ kind: "unknown", reason });

/** Steam's record, when the game sits in a Steam library. `undefined` = not a Steam install. */
async function readSteamRecord(gameDir: string, tried: string[], executable?: string): Promise<VanillaList | undefined> {
  const commonDir = path.dirname(gameDir);
  const steamapps = path.dirname(commonDir);
  if (path.basename(commonDir).toLowerCase() !== "common" || path.basename(steamapps).toLowerCase() !== "steamapps") {
    return undefined;
  }
  let names: string[];
  try {
    names = (await fsp.readdir(steamapps)).filter((n) => /^appmanifest_\d+\.acf$/i.test(n)).sort();
  } catch {
    return undefined;
  }
  /**
   * EVERY app whose install folder is this one, not the first. Bethesda's
   * Creation Kits are separate Steam apps that install into the game's own
   * folder, and their appmanifest ids sort BEFORE the game's (1946160 < 377160
   * as file names). Taking the first match made the Creation Kit's depot the
   * "vanilla" list, and the game's own .esm and archives came out foreign.
   * The folder holds the union of what every app put there.
   */
  const folder = path.basename(gameDir).toLowerCase();
  const matches: Array<{ acfPath: string; app: SteamAppManifest }> = [];
  for (const name of names) {
    const acfPath = path.join(steamapps, name);
    try {
      const app = parseAppManifest(await fsp.readFile(acfPath, "utf8"));
      if (app !== undefined && app.installDir.toLowerCase() === folder) matches.push({ acfPath, app });
    } catch {
      // An unreadable acf for SOME app: only matters if it was ours, which we
      // cannot tell — so the whole record is not trustworthy.
      return unknown(`Steam's ${acfPath} could not be read, and it may belong to this game.`);
    }
  }
  if (matches.length === 0) return undefined;

  const perApp: StoreFile[][] = [];
  const used: string[] = [];
  for (const { acfPath, app } of matches) {
    const appFiles: StoreFile[] = [];
    perApp.push(appFiles);
    tried.push(acfPath);
    if (app.stateFlags !== undefined && app.stateFlags !== STEAM_FULLY_INSTALLED) {
      return unknown(`Steam reports app ${app.appId} is not fully installed or is updating (StateFlags ${app.stateFlags}), so its file list is in flux.`);
    }
    const cacheDirs = [
      ...(app.launcherPath !== undefined ? [path.join(path.dirname(app.launcherPath), "depotcache")] : []),
      path.join(path.dirname(steamapps), "depotcache"),
      path.join(steamapps, "depotcache"),
    ];
    for (const depot of app.depots) {
      const fileName = `${depot.depotId}_${depot.manifestId}.manifest`;
      let found: Buffer | undefined;
      for (const dir of cacheDirs) {
        try {
          found = await fsp.readFile(path.join(dir, fileName));
          used.push(path.join(dir, fileName));
          break;
        } catch {
          tried.push(path.join(dir, fileName));
        }
      }
      if (found === undefined) {
        if (depot.size === 0) continue;
        return unknown(
          `Steam's record for app ${app.appId} depot ${depot.depotId} (${fileName}) is not in depotcache — a partial list would call the game's own files foreign.`,
        );
      }
      const manifest = parseDepotManifest(found);
      if (manifest === undefined || manifest.filenamesEncrypted) {
        return unknown(
          `Steam's depot manifest ${fileName} could not be read${manifest?.filenamesEncrypted === true ? " (file names are encrypted)" : ""}.`,
        );
      }
      appFiles.push(...manifest.files);
    }
  }
  /**
   * The game's own app(s) are the ones listing its executable; the rest are
   * companions installed into the same folder (the Creation Kit). A missing
   * companion file is not a damaged game: moonstriker2514 (Meridia, 2026-12-12)
   * was told 56 game files were missing — CreationKit.exe, Data/Scripts.zip —
   * after a downgrade, and to verify, which would have undone the downgrade.
   * Companion files still count as the store's (never foreign) when present.
   */
  const exe = executable !== undefined ? segmentsOf(executable).join("/").toLowerCase() : undefined;
  const listsExe = (list: StoreFile[]): boolean => exe !== undefined && list.some((f) => f.path.toLowerCase() === exe);
  const anyListsExe = perApp.some(listsExe);
  const files = new Map<string, StoreFile>();
  for (const list of perApp) {
    if (anyListsExe && !listsExe(list)) continue;
    for (const f of list) {
      const key = f.path.toLowerCase();
      const prior = files.get(key);
      if (prior === undefined) files.set(key, f);
      else if (prior.size !== f.size) files.set(key, { path: prior.path, required: true }); // two depots disagree: size unknown
    }
  }
  if (anyListsExe) {
    for (const list of perApp) {
      if (listsExe(list)) continue;
      for (const f of list) {
        const key = f.path.toLowerCase();
        if (!files.has(key)) files.set(key, { ...f, required: false });
      }
    }
  }
  if (files.size === 0) return unknown(`Steam apps ${matches.map((m) => m.app.appId).join(", ")} list no readable depots.`);
  return {
    kind: "known",
    source: "steam",
    detail: `Steam apps ${matches.map((m) => m.app.appId).join(", ")} (${matches.map((m) => m.acfPath).join(", ")}) → ${used.join(", ")}`,
    files: [...files.values()],
    ownedRootPrefixes: [],
  };
}

/** GOG Galaxy's record. `undefined` = no galaxy file list. */
async function readGogRecord(gameDir: string, tried: string[]): Promise<VanillaList | undefined> {
  const gogList = path.join(gameDir, "goggame-galaxyFileList.ini");
  tried.push(gogList);
  let text: string;
  try {
    text = await fsp.readFile(gogList, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseGogFileList(text);
  // Each section declares how many entries it has. A mismatch is a list
  // truncated mid-write — partial, so not trustworthy.
  const short = parsed.sections.filter((s) => s.declared !== undefined && s.declared !== s.found);
  if (short.length > 0) {
    return unknown(
      `GOG's ${gogList} is incomplete (${short.map((s) => `[${s.name}] declares ${s.declared}, lists ${s.found}`).join("; ")}).`,
    );
  }
  if (parsed.productIds.length === 0 || !parsed.files.some((f) => f.required)) {
    return unknown(`GOG's ${gogList} has no game product section — only redistributables.`);
  }
  return {
    kind: "known",
    source: "gog",
    detail: `${gogList} (products ${parsed.productIds.join(", ")})`,
    files: parsed.files,
    ownedRootPrefixes: parsed.productIds.map((id) => `goggame-${id}.`),
  };
}

/**
 * GOG's hash databases, for a GOG folder Galaxy did not install (Heroic, an
 * offline installer). `undefined` = there are none.
 *
 * A GOTY edition is several products — the game and each add-on — each with
 * its own `goggame-<id>.info` and `.hashdb`. A list from only some of them
 * would call the rest of the game's files foreign, and those are what Install
 * moves into quarantine, so one product without its database makes the whole
 * record unknown.
 */
async function readGogHashdbRecord(gameDir: string, tried: string[]): Promise<VanillaList | undefined> {
  tried.push(path.join(gameDir, "goggame-<id>.hashdb"));
  let names: string[];
  try {
    names = await fsp.readdir(gameDir);
  } catch {
    return undefined;
  }
  const idOf = (name: string, extension: "hashdb" | "info"): string | undefined =>
    new RegExp(`^goggame-(\\d+)\\.${extension}$`, "i").exec(name)?.[1];
  const hashdbs = names.filter((n) => idOf(n, "hashdb") !== undefined).sort();
  if (hashdbs.length === 0) return undefined;
  const ids = hashdbs.map((n) => idOf(n, "hashdb")!);
  const uncovered = names.map((n) => idOf(n, "info")).filter((id): id is string => id !== undefined && !ids.includes(id));
  if (uncovered.length > 0) {
    return unknown(
      `GOG product${uncovered.length === 1 ? "" : "s"} ${uncovered.join(", ")} ${uncovered.length === 1 ? "is" : "are"} installed in ${gameDir} (goggame-<id>.info) without a goggame-<id>.hashdb, so the hash databases do not cover the whole game.`,
    );
  }
  const files = new Map<string, StoreFile>();
  for (const name of hashdbs) {
    const full = path.join(gameDir, name);
    let data: Buffer;
    try {
      const entries = (await listZipEntries(full)).filter((e) => !e.isDirectory);
      if (entries.length !== 1) return unknown(`GOG's ${full} holds ${entries.length} entries; a hash database holds one.`);
      data = await readZipEntry(full, entries[0]!.name);
    } catch (err) {
      return unknown(`GOG's ${full} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = parseGogHashdb(data);
    if (!parsed.ok) return unknown(`GOG's ${full} is not a hash database Event Horizon can read: ${parsed.reason}.`);
    for (const f of parsed.files) {
      if (!files.has(f.path.toLowerCase())) files.set(f.path.toLowerCase(), f);
    }
  }
  if (files.size === 0) return unknown(`GOG's hash databases in ${gameDir} list no files.`);
  return {
    kind: "known",
    source: "gog",
    detail: `${hashdbs.map((n) => path.join(gameDir, n)).join(", ")} (products ${ids.join(", ")})`,
    files: [...files.values()],
    ownedRootPrefixes: ids.map((id) => `goggame-${id}.`),
  };
}

/**
 * The store's record of this install, or why there is none.
 *
 * A Steam library layout is asked first: GOG files copied into a Steam install
 * (the tester's own incident class) bring a galaxy file list along, and the
 * folder is still Steam's.
 */
export async function loadVanillaList(
  gameDir: string,
  options: {
    /** The game's executable, relative to its folder. A record that does not list it is some other app's. */
    executable?: string;
  } = {},
): Promise<VanillaList> {
  const tried: string[] = [];
  const list =
    (await readSteamRecord(gameDir, tried, options.executable)) ??
    (await readGogRecord(gameDir, tried)) ??
    (await readGogHashdbRecord(gameDir, tried)) ??
    unknown(
      "No store install record was found (no GOG Galaxy file list or GOG hash database, and the game is not in a Steam library with its depot manifests). " +
        `Looked for: ${tried.join("; ")}`,
    );
  if (list.kind === "known" && options.executable !== undefined) {
    const exe = segmentsOf(options.executable).join("/").toLowerCase();
    if (!list.files.some((f) => f.path.toLowerCase() === exe)) {
      return unknown(
        `The ${list.source} record (${list.detail}) does not list the game's executable ${options.executable}, so it is not a record of this game.`,
      );
    }
  }
  return list;
}

/**
 * Creation Club content the GAME knows about. `.ccc` lists plugin names;
 * `ContentCatalog.txt` (JSON, beside plugins.txt) lists every file of every
 * Creation the player downloaded in-game.
 */
export async function loadCreationAllowlist(
  gameDir: string,
  localGameDir: string | undefined,
): Promise<CreationAllowlist & { sources: string[]; titles: Map<string, string> }> {
  const names = new Set<string>();
  const stems = new Set<string>();
  const updatedInGame = new Set<string>();
  const sources: string[] = [];
  /** Lower-case file name → the Creation's title, from the catalog (a build records these for players). */
  const titles = new Map<string, string>();
  try {
    for (const name of await fsp.readdir(gameDir)) {
      if (!name.toLowerCase().endsWith(".ccc")) continue;
      const text = await fsp.readFile(path.join(gameDir, name), "utf8");
      sources.push(name);
      for (const line of text.split(/\r?\n/)) {
        const plugin = line.trim().toLowerCase();
        if (plugin.length === 0) continue;
        names.add(plugin);
        stems.add(plugin.replace(/\.[^.]+$/, ""));
      }
    }
  } catch {
    // No readable root: nothing to allow.
  }
  if (localGameDir !== undefined) {
    const catalog = path.join(localGameDir, "ContentCatalog.txt");
    try {
      const json = JSON.parse(await fsp.readFile(catalog, "utf8")) as Record<string, { Files?: unknown; Title?: unknown }>;
      sources.push(catalog);
      for (const item of Object.values(json)) {
        if (!Array.isArray(item?.Files)) continue;
        const title = typeof item.Title === "string" && item.Title.trim().length > 0 ? item.Title.trim() : undefined;
        for (const f of item.Files) {
          if (typeof f !== "string") continue;
          const lower = f.trim().toLowerCase();
          names.add(lower);
          updatedInGame.add(lower);
          if (title !== undefined) titles.set(lower, title);
          if (!ARCHIVE.test(lower)) stems.add(lower.replace(/\.[^.]+$/, ""));
        }
      }
    } catch {
      // Absent or unparseable: nothing downloaded in-game that we can vouch for.
    }
  }
  return { names, stems, updatedInGame, sources, titles };
}

/** Sibling folders whose names differ only in letter case. */
export type CaseSplit = {
  /** The folder that holds them, relative to the game root ("" for the root). */
  parent: string;
  /** Each spelling with the files under it, most files first. */
  spellings: Array<{ name: string; files: number }>;
};

/**
 * Folders split by letter case: `Data/Meshes/gal` beside `Data/Meshes/Gal`.
 *
 * Windows cannot hold both, so the game only ever opens one of them. On Linux
 * the filesystem can, and under Wine/Proton the game sees one and every file in
 * the other is invisible (sudo_bluuuk, 2026-10-25: 9 pairs, 163 files — the
 * eyelash face-morph file and 115 NPC hair meshes — and the game crashed).
 * Only the topmost split of a branch is reported: children of two spellings
 * are not siblings.
 */
export function findCaseSplitFolders(entries: ReadonlyArray<{ path: string }>): CaseSplit[] {
  // parent (exact) → lowercased name → exact name → files under it
  const byParent = new Map<string, Map<string, Map<string, number>>>();
  for (const e of entries) {
    const segs = e.path.split("/");
    let parent = "";
    for (let i = 0; i < segs.length - 1; i++) {
      const name = segs[i]!;
      const groups = byParent.get(parent) ?? new Map<string, Map<string, number>>();
      byParent.set(parent, groups);
      const spellings = groups.get(name.toLowerCase()) ?? new Map<string, number>();
      groups.set(name.toLowerCase(), spellings);
      spellings.set(name, (spellings.get(name) ?? 0) + 1);
      parent = parent === "" ? name : `${parent}/${name}`;
    }
  }
  const out: CaseSplit[] = [];
  for (const [parent, groups] of byParent) {
    for (const spellings of groups.values()) {
      if (spellings.size < 2) continue;
      out.push({
        parent,
        spellings: [...spellings]
          .map(([name, files]) => ({ name, files }))
          .sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : 1)),
      });
    }
  }
  return out.sort((a, b) => (a.parent < b.parent ? -1 : a.parent > b.parent ? 1 : 0));
}

export type GameFolderScan = {
  report: GameFolderReport;
  /** Sibling folders that differ only in case; absent from scans made before 0.2.91. */
  caseSplits?: CaseSplit[];
  manifests: DeploymentManifestSummary[];
  /** Files Vortex currently has deployed, per its manifests. */
  deployedCount: number;
  unreadable: string[];
  linkedDirs: string[];
  creationSources: string[];
  /** Root DLLs left alone because a tool beside the game references them, with those tools. */
  toolDlls: Array<{ dll: string; owners: string[] }>;
};

export async function scanGameFolder(args: {
  gameDir: string;
  /** See classifyGameFolder: an update of the installed collection keeps MCM's player settings. */
  keepPlayerSettings?: boolean;
  /** See classifyGameFolder. */
  generatedFolders?: readonly string[];
  localGameDir?: string;
  /** Lower-case paths, relative to the game root, of declared prerequisites. */
  declared: ReadonlySet<string>;
  /** The game's executable, relative to its folder — the store record must list it. */
  executable?: string;
  /** Already loaded by the caller; read from disk when absent. */
  vanilla?: VanillaList;
  signal?: AbortSignal;
}): Promise<GameFolderScan> {
  const { gameDir } = args;
  const walk = await walkFolder(gameDir, {
    loadSurfaceOnly: true,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });
  const [storeList, deployment, creations] = await Promise.all([
    args.vanilla ?? loadVanillaList(gameDir, args.executable !== undefined ? { executable: args.executable } : {}),
    readDeployedFiles(gameDir, walk.entries),
    loadCreationAllowlist(gameDir, args.localGameDir),
  ]);

  // A scan that could not see everything cannot vouch for anything.
  const blind: string[] = [];
  if (walk.linkedDirs.length > 0) {
    blind.push(
      `${walk.linkedDirs.length} folder(s) are links to somewhere else (${walk.linkedDirs.slice(0, 5).join(", ")}${walk.linkedDirs.length > 5 ? ", …" : ""}); Event Horizon neither follows nor moves them.`,
    );
  }
  if (walk.unreadable.length > 0) {
    blind.push(`${walk.unreadable.length} location(s) could not be read (${walk.unreadable.slice(0, 5).join(", ")}${walk.unreadable.length > 5 ? ", …" : ""}).`);
  }
  if (deployment.unreadable.length > 0) {
    blind.push(`Vortex deployment manifest(s) could not be read (${deployment.unreadable.join(", ")}), so deployed files cannot be told apart.`);
  }
  const vanilla: VanillaList = blind.length > 0 ? unknown(blind.join(" ")) : storeList;

  // The store records files outside the load surface too (`Fallout4/Fallout4Prefs.ini`).
  // Stat just those, so "missing" is not reported for files the walk never visited.
  const entries = [...walk.entries];
  if (vanilla.kind === "known") {
    for (const f of vanilla.files) {
      if (f.path.toLowerCase().startsWith("data/") || !f.path.includes("/")) continue;
      try {
        const st = await fsp.lstat(path.join(gameDir, f.path));
        if (st.isFile() || st.isSymbolicLink()) {
          entries.push({ path: f.path, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
        }
      } catch {
        // Missing — classifyGameFolder reports it if the store requires it.
      }
    }
  }

  // Which root DLLs belong to a tool beside the game. Only meaningful with a
  // store record: without one, the game's own executables cannot be named.
  let toolOwned = new Map<string, string[]>();
  if (vanilla.kind === "known") {
    const gameExes = new Set(
      vanilla.files.filter((f) => !f.path.includes("/") && /\.exe$/i.test(f.path)).map((f) => f.path.toLowerCase()),
    );
    if (args.executable !== undefined && segmentsOf(args.executable).length === 1) {
      gameExes.add(args.executable.toLowerCase());
    }
    for (const loader of scriptExtenderLoaders()) gameExes.add(loader);
    toolOwned = (await rootDllOwnership({ gameDir, gameExes })).toolOwned;
  }

  const report = classifyGameFolder({
    entries,
    vanilla,
    deployed: deployment.deployed,
    creations,
    declared: args.declared,
    toolOwned: new Set(toolOwned.keys()),
    ...(args.keepPlayerSettings === true ? { keepPlayerSettings: true } : {}),
    ...((args.generatedFolders?.length ?? 0) > 0 ? { generatedFolders: args.generatedFolders } : {}),
  });
  return {
    report,
    caseSplits: findCaseSplitFolders(walk.entries),
    manifests: deployment.manifests,
    deployedCount: deployment.manifests.reduce((n, m) => n + m.files, 0),
    unreadable: [...walk.unreadable, ...deployment.unreadable],
    linkedDirs: walk.linkedDirs,
    creationSources: creations.sources,
    toolDlls: [...toolOwned.entries()]
      .filter(([dll]) => entries.some((e) => e.path.toLowerCase() === dll))
      .map(([dll, owners]) => ({ dll, owners })),
  };
}
