/**
 * ──────────────────────────────────────────────────────────────────────
 * The environment preflight: probe, decide, log.
 *
 * Runs while a collection loads (so the preview can say it), again when
 * Install is clicked (the machine may have changed in between), and before
 * Play. Every probe here is IO and every verdict comes from
 * environmentChecks.ts, so what the user sees and what the log records are the
 * same decision.
 *
 * The log is the point for remote testers: each check is written with its
 * evidence — the folder Vortex has, the Prefs path looked for, which DLL lacks
 * which export, where the vanilla list came from and what did not match it — so
 * a tester's log alone says why an install was refused.
 * ──────────────────────────────────────────────────────────────────────
 */

import * as fsp from "fs/promises";
import * as path from "path";

import { ehLog } from "../logging/ehLog";
import { probeFilesFor, scriptExtenderFor } from "../manifest/externalDependencies";
import { isMachineOwned, parseIni } from "../manifest/gameIni";
import { rebaseUnder, segmentsOf } from "../paths";
import { probeWinePrefix, type WineHost, type WinePrefixProbe } from "../proton";
import type { EhcollExternalDependency } from "../../types/ehcoll";
import { probeImportMismatches, type ImportProbe } from "./binaryImports";
import {
  decideBinaryImports,
  decideFolderCase,
  decideGameFolder,
  decideGameLanguage,
  decideGameManaged,
  decideIniLeftovers,
  decideLauncherRan,
  decideOwnedMasters,
  decideProtectedLocation,
  decideSyncedFolder,
  decideScreenSize,
  decideSettingsFolder,
  decideWinePrefix,
  type DisplayTweaks,
  type EnvironmentCheck,
  type GameLanguageReading,
  type PrefsDisplay,
  type IniLeftover,
  type SyncedRoot,
} from "./environmentChecks";
import {
  groupEntries,
  loadVanillaList,
  scanGameFolder,
  type GameFolderScan,
} from "./gameFolderScan";

/** Everything the preflight needs from Vortex and the OS, read once. */
export type PreflightFacts = {
  gameId: string;
  gameName: string;
  discoveredPath?: string;
  store?: string;
  /** The game's executable, relative to its folder. */
  executable?: string;
  /** Where the launcher writes `<Game>Prefs.ini` for this store. */
  prefsPath?: string;
  /** Whether the game's own launcher writes the Prefs file (false: the game does). */
  hasLauncher?: boolean;
  /** The store-correct My Games folder and this game's INI file names. */
  iniDir?: string;
  iniFiles?: string[];
  /** `section.key`, lower-case, of every INI setting the collection ships. */
  collectionIniKeys?: ReadonlySet<string>;
  /** `%LOCALAPPDATA%\<game folder>` — plugins.txt and ContentCatalog.txt. */
  localGameDir?: string;
  /** Lower-case paths, relative to the game root, of the collection's declared prerequisites. */
  declared: ReadonlySet<string>;
  protectedRoots: string[];
  /** Folders OneDrive and Dropbox upload from, as this machine reports them (syncedFolders.ts). */
  syncedRoots: SyncedRoot[];
  /** Vortex's mods (staging) folder for this game. Move advice names its drive. */
  stagingDir?: string;
  /**
   * The Creation Club files the collection needs (`manifest.game.userOwnedMasters`). Only an install has a
   * collection to ask, so absent means "not an install" and the check does not run; `recorded` undefined means the
   * package predates the list.
   */
  ownedMasters?: { recorded: readonly string[] | undefined; titles?: Readonly<Record<string, string>> };
  /**
   * The game language the collection needs (`manifest.game.requiredLanguage`, lower-case). Only an install
   * has a collection to ask; absent means no language check.
   */
  requiredLanguage?: string;
  wine: boolean;
  /** Windows' real Documents folder (the known folder), as Vortex reports it. */
  documentsPath?: string;
  /** An update of the collection already installed: the folder scan keeps MCM's player settings. */
  keepPlayerSettings?: boolean;
  /** Folders the collection's mods write while the game runs (generatedFolderPrefixes): the folder scan keeps them. */
  generatedFolders?: readonly string[];
  /** Vortex's user folder (C:\users\<name> under Wine) — the settings paths above live inside it. */
  userProfileDir?: string;
  /** Under Wine: where the Linux side is, as Wine reports it. */
  wineHost?: WineHost;
  /** The screen Vortex is on, in real pixels. Absent: not read, and the screen-size check does not run. */
  screen?: { width: number; height: number };
  /** The active Vortex profile's own copy of the Prefs file, when the profile keeps local game settings. */
  profilePrefsPath?: string;
};

export type EnvironmentReport = {
  gameId: string;
  gameName: string;
  gameDir?: string;
  store?: string;
  executable?: string;
  checks: EnvironmentCheck[];
  imports?: ImportProbe;
  folder?: GameFolderScan;
  /** Under Wine: the game's prefix, and whether Vortex writes into the folders it reads. */
  winePrefix?: WinePrefixProbe;
};

const DESTINATION_PREFIX: Record<string, string> = {
  "<gameDir>": "",
  "<dataDir>": "data/",
  "<scripts>": "data/scripts/",
};

/**
 * The files a collection declares as prerequisites, as game-root-relative keys.
 *
 * The manifest records only the files the curator's detection FOUND; the
 * prerequisite's own probe knows every file it consists of (ENB's instructions
 * copy d3dcompiler_46e.dll too), so both are allowed — otherwise cleaning moves
 * half of a prerequisite the user was told to install.
 */
export function declaredPrerequisitePaths(
  deps: readonly EhcollExternalDependency[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const dep of deps ?? []) {
    const prefix = DESTINATION_PREFIX[dep.destination] ?? "";
    for (const f of dep.files) {
      out.add(`${prefix}${segmentsOf(f.relPath).join("/")}`.toLowerCase());
    }
    for (const name of probeFilesFor(dep.id)) out.add(name.toLowerCase());
  }
  return out;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * The game's Data folder and the lower-case names in it. A game folder with no
 * Data folder has none of its files; one that cannot be listed is unknown.
 */
async function dataFolderNames(gameDir: string): Promise<{ dir: string; names?: Set<string> }> {
  let entries: string[];
  try {
    entries = await fsp.readdir(gameDir);
  } catch {
    return { dir: path.join(gameDir, "Data") };
  }
  const data = entries.find((e) => e.toLowerCase() === "data");
  if (data === undefined) return { dir: path.join(gameDir, "Data"), names: new Set() };
  const dir = path.join(gameDir, data);
  try {
    return { dir, names: new Set((await fsp.readdir(dir)).map((n) => n.toLowerCase())) };
  } catch {
    return { dir };
  }
}

/**
 * The game's `[General] sLanguage`, first hit wins: `<Game>Custom.ini`, then
 * `<Game>.ini` in My Games, then `<Game>_Default.ini` in the game folder (the
 * template the main INI is made from). Under Wine `iniDir` is already the
 * game's prefix. `<Game>` comes from the `_Default.ini`'s name, or from the
 * store's INI list when the game folder has none.
 */
export async function readGameLanguage(
  iniDir: string | undefined,
  iniFiles: readonly string[] | undefined,
  gameDir: string,
): Promise<{ found?: GameLanguageReading; looked: string[] }> {
  let names: string[] = [];
  try {
    names = await fsp.readdir(gameDir);
  } catch {
    // No defaults file to read; My Games can still answer.
  }
  const defaultsFile = names.find((n) => /^[^_]+_default\.ini$/i.test(n));
  const base =
    defaultsFile?.replace(/_default\.ini$/i, "") ??
    iniFiles?.find((f) => /custom\.ini$/i.test(f))?.replace(/custom\.ini$/i, "");
  const candidates: string[] = [];
  if (iniDir !== undefined && base !== undefined) {
    candidates.push(path.join(iniDir, `${base}Custom.ini`), path.join(iniDir, `${base}.ini`));
  }
  if (defaultsFile !== undefined) candidates.push(path.join(gameDir, defaultsFile));
  const looked: string[] = [];
  for (const file of candidates) {
    looked.push(file);
    let text: string;
    try {
      text = await fsp.readFile(file, "utf8");
    } catch {
      continue;
    }
    const hit = parseIni(text).find(
      (s) => s.section.toLowerCase() === "general" && s.key.toLowerCase() === "slanguage" && s.value.trim().length > 0,
    );
    if (hit !== undefined) return { found: { value: hit.value.trim(), file }, looked };
  }
  return { looked };
}

/** Language tags of `* - Voices_<tag>.ba2` in Data, lower-case and sorted; undefined when Data was not read. */
function voiceLanguages(names: ReadonlySet<string> | undefined): string[] | undefined {
  if (names === undefined) return undefined;
  const tags = new Set<string>();
  for (const n of names) {
    const m = / - voices_([a-z]+)\.ba2$/.exec(n);
    if (m !== null) tags.add(m[1]!);
  }
  return [...tags].sort();
}

type SettingsPaths = Pick<PreflightFacts, "prefsPath" | "iniDir" | "localGameDir">;

/**
 * The game's own settings paths when its prefix and user folder were found —
 * the same places, inside the game's prefix instead of Vortex's.
 */
function gameSideSettings(facts: PreflightFacts, probe: WinePrefixProbe): SettingsPaths {
  const from = facts.userProfileDir;
  const to = probe.gameUserDir;
  if (from === undefined || to === undefined) return facts;
  // Vortex's own paths are Windows paths, so they compare case-insensitively even under Wine.
  const move = (p: string | undefined): string | undefined =>
    p === undefined ? undefined : (rebaseUnder(from, to, p, "insensitive") ?? p);
  const prefsPath = move(facts.prefsPath);
  const iniDir = move(facts.iniDir);
  const localGameDir = move(facts.localGameDir);
  return {
    ...(prefsPath !== undefined ? { prefsPath } : {}),
    ...(iniDir !== undefined ? { iniDir } : {}),
    ...(localGameDir !== undefined ? { localGameDir } : {}),
  };
}

/** Did the game's launcher write this Prefs file? `undefined` when that cannot be judged. */
async function launcherWrotePrefs(prefsPath: string, hasLauncher: boolean | undefined): Promise<boolean | undefined> {
  if (hasLauncher !== true) return undefined;
  try {
    return parseIni(await fsp.readFile(prefsPath, "utf8")).some((s) => isMachineOwned(s.key));
  } catch {
    return undefined;
  }
}

/** A number or flag value without a trailing `; comment` or `# comment`. */
const bare = (v: string | undefined): string | undefined => v?.split(/[;#]/)[0]?.trim();

const intValue = (v: string | undefined): number | undefined => {
  const t = bare(v);
  if (t === undefined || !/^\d+$/.test(t)) return undefined;
  return Number.parseInt(t, 10);
};

const boolValue = (v: string | undefined): boolean | undefined => {
  const t = bare(v)?.toLowerCase();
  if (t === "1" || t === "true") return true;
  if (t === "0" || t === "false") return false;
  return undefined;
};

/** The Prefs file's [Display] window lines. `undefined` when the file cannot be read. */
async function readPrefsDisplay(prefsPath: string): Promise<PrefsDisplay | undefined> {
  let settings;
  try {
    settings = parseIni(await fsp.readFile(prefsPath, "utf8"));
  } catch {
    return undefined;
  }
  const get = (key: string): string | undefined =>
    settings.find((s) => s.section.toLowerCase() === "display" && s.key.trim().toLowerCase() === key)?.value;
  const out: PrefsDisplay = {};
  const width = intValue(get("isize w"));
  const height = intValue(get("isize h"));
  const fullScreen = boolValue(get("bfull screen"));
  const borderless = boolValue(get("bborderless"));
  if (width !== undefined) out.width = width;
  if (height !== undefined) out.height = height;
  if (fullScreen !== undefined) out.fullScreen = fullScreen;
  if (borderless !== undefined) out.borderless = borderless;
  return out;
}

/**
 * SSE Display Tweaks' deployed INI, when the game has it. Its Fullscreen,
 * Borderless and Resolution lines override the Prefs file, and
 * BorderlessUpscale stretches a smaller window to the screen.
 */
async function readDisplayTweaks(gameDir: string): Promise<DisplayTweaks | undefined> {
  const file = path.join(gameDir, "Data", "SKSE", "Plugins", "SSEDisplayTweaks.ini");
  let settings;
  try {
    settings = parseIni(await fsp.readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  const get = (key: string): string | undefined => settings.find((s) => s.key.trim().toLowerCase() === key)?.value;
  const out: DisplayTweaks = { path: file };
  const fullscreen = boolValue(get("fullscreen"));
  const borderless = boolValue(get("borderless"));
  const upscale = boolValue(get("borderlessupscale"));
  const res = /^(\d+)\s*x\s*(\d+)$/i.exec(bare(get("resolution")) ?? "");
  if (fullscreen !== undefined) out.fullscreen = fullscreen;
  if (borderless !== undefined) out.borderless = borderless;
  if (upscale !== undefined) out.borderlessUpscale = upscale;
  if (res !== null) out.resolution = { width: Number(res[1]), height: Number(res[2]) };
  return out;
}

/** `[Archive]` settings in the user's INIs that differ from the game's `<Game>_Default.ini`. */
async function findIniLeftovers(facts: PreflightFacts, gameDir: string): Promise<{ defaultsFile?: string; leftovers: IniLeftover[] }> {
  if (facts.iniDir === undefined || facts.iniFiles === undefined) return { leftovers: [] };
  let names: string[];
  try {
    names = await fsp.readdir(gameDir);
  } catch {
    return { leftovers: [] };
  }
  const defaultsFile = names.find((n) => /^[^_]+_default\.ini$/i.test(n));
  if (defaultsFile === undefined) return { leftovers: [] };
  let defaults: Map<string, string>;
  try {
    defaults = new Map(
      parseIni(await fsp.readFile(path.join(gameDir, defaultsFile), "utf8"))
        .filter((s) => s.section.toLowerCase() === "archive")
        .map((s) => [s.key.toLowerCase(), s.value]),
    );
  } catch {
    return { leftovers: [] };
  }
  const leftovers: IniLeftover[] = [];
  for (const file of facts.iniFiles) {
    let text: string;
    try {
      text = await fsp.readFile(path.join(facts.iniDir, file), "utf8");
    } catch {
      continue;
    }
    for (const s of parseIni(text)) {
      if (s.section.toLowerCase() !== "archive") continue;
      const key = s.key.toLowerCase();
      if (facts.collectionIniKeys?.has(`archive.${key}`) === true) continue;
      const dflt = defaults.get(key);
      if (dflt === s.value) continue;
      leftovers.push({ file, key: s.key, value: s.value, ...(dflt !== undefined ? { defaultValue: dflt } : {}) });
    }
  }
  return { defaultsFile, leftovers };
}

export async function runEnvironmentPreflight(
  facts: PreflightFacts,
  options: { scanFolder: boolean; context: string; signal?: AbortSignal },
): Promise<EnvironmentReport> {
  const startedAt = Date.now();
  const gameDir = facts.discoveredPath;
  const dirExists = gameDir !== undefined && (await isDirectory(gameDir));
  const exeExists =
    dirExists && facts.executable !== undefined && (await isFile(path.join(gameDir!, facts.executable)));

  const report: EnvironmentReport = {
    gameId: facts.gameId,
    gameName: facts.gameName,
    ...(gameDir !== undefined ? { gameDir } : {}),
    ...(facts.store !== undefined ? { store: facts.store } : {}),
    ...(facts.executable !== undefined ? { executable: facts.executable } : {}),
    checks: [],
  };

  report.checks.push(
    decideGameManaged({
      gameName: facts.gameName,
      discoveredPath: gameDir,
      executable: facts.executable,
      dirExists,
      exeExists,
    }),
  );
  // Under Wine the game can run in another prefix than Vortex. Its settings are
  // read where the GAME keeps them, and whether Vortex writes to the same place
  // is a check of its own.
  let settings: SettingsPaths = facts;
  if (facts.wine && facts.wineHost !== undefined && dirExists) {
    const probe = await probeWinePrefix({
      gameDir: gameDir!,
      host: facts.wineHost,
      vortexUserDir: facts.userProfileDir,
      folders: [
        { label: "the INI files", vortexDir: facts.iniDir },
        { label: "plugins.txt, the load order", vortexDir: facts.localGameDir },
      ],
    });
    report.winePrefix = probe;
    report.checks.push(decideWinePrefix({ gameName: facts.gameName, probe }));
    settings = gameSideSettings(facts, probe);
  }
  const prefsPath = settings.prefsPath;
  const prefsExists = prefsPath !== undefined && (await isFile(prefsPath));
  report.checks.push(
    decideLauncherRan({
      gameName: facts.gameName,
      prefsPath,
      exists: prefsExists,
      launcherWrote: prefsExists ? await launcherWrotePrefs(prefsPath!, facts.hasLauncher) : undefined,
      hasLauncher: facts.hasLauncher,
      store: facts.store,
      wine: facts.wine,
      launcher: report.winePrefix?.gameUserDir !== undefined ? report.winePrefix.game?.source : undefined,
    }),
  );

  // Not under Wine: there the settings live in the prefix, checked above.
  if (!facts.wine) {
    const plainDocuments = facts.userProfileDir !== undefined ? path.join(facts.userProfileDir, "Documents") : undefined;
    const docs = facts.documentsPath;
    const iniDir = facts.iniDir;
    const elsewhere =
      plainDocuments !== undefined &&
      docs !== undefined &&
      iniDir !== undefined &&
      iniDir.toLowerCase().startsWith(docs.toLowerCase()) &&
      plainDocuments.toLowerCase() !== docs.toLowerCase()
        ? path.join(plainDocuments, iniDir.slice(docs.length))
        : undefined;
    report.checks.push(
      decideSettingsFolder({
        gameName: facts.gameName,
        iniDir,
        plainDocuments,
        documents: docs,
        syncedRoots: facts.syncedRoots,
        otherCopyExists: elsewhere !== undefined && (await isDirectory(elsewhere)),
      }),
    );
  }

  if (gameDir === undefined || !dirExists) {
    logEnvironmentReport(report, options.context, Date.now() - startedAt);
    return report;
  }

  report.checks.push(
    decideProtectedLocation({
      gameName: facts.gameName,
      gameDir,
      protectedRoots: facts.protectedRoots,
      wine: facts.wine,
      store: facts.store,
      stagingDir: facts.stagingDir,
    }),
    decideSyncedFolder({
      gameName: facts.gameName,
      gameDir,
      syncedRoots: facts.syncedRoots,
      store: facts.store,
      stagingDir: facts.stagingDir,
    }),
  );
  // Only where the launcher writes the window size into the Prefs file, and only
  // when the screen was read: a check that cannot know the screen says nothing.
  if (facts.screen !== undefined && facts.hasLauncher === true && prefsExists) {
    const tweaks = facts.gameId === "skyrimse" ? await readDisplayTweaks(gameDir) : undefined;
    report.checks.push(
      decideScreenSize({
        gameName: facts.gameName,
        prefsPath,
        prefs: await readPrefsDisplay(prefsPath!),
        tweaks,
        screen: facts.screen,
        profilePrefsPath: facts.profilePrefsPath,
      }),
    );
  }
  if (facts.ownedMasters !== undefined) {
    const recorded = facts.ownedMasters.recorded;
    const data = recorded !== undefined && recorded.length > 0 ? await dataFolderNames(gameDir) : undefined;
    report.checks.push(
      decideOwnedMasters({
        gameId: facts.gameId,
        gameName: facts.gameName,
        store: facts.store,
        recorded,
        titles: facts.ownedMasters.titles,
        dataDir: data?.dir,
        present: data?.names,
      }),
    );
  }
  if (facts.requiredLanguage !== undefined) {
    const reading = await readGameLanguage(settings.iniDir, facts.iniFiles, gameDir);
    const data = await dataFolderNames(gameDir);
    report.checks.push(
      decideGameLanguage({
        gameName: facts.gameName,
        store: facts.store,
        required: facts.requiredLanguage,
        found: reading.found,
        looked: reading.looked,
        voiceLanguages: voiceLanguages(data.names),
      }),
    );
  }

  const vanilla = await loadVanillaList(gameDir, facts.executable !== undefined ? { executable: facts.executable } : {});
  const vanillaRootNames = new Set(
    vanilla.kind === "known"
      ? vanilla.files.filter((f) => !f.path.includes("/")).map((f) => f.path.toLowerCase())
      : [],
  );
  // Which executables to hold to the loader check. With a store record: the
  // store's own, because a stray tool beside the game (GOG's Creation Kit is a
  // Steam build) legitimately mismatches. Without one: every root executable,
  // and nothing it finds can block — it cannot tell a game file from a tool.
  let exeNames: string[];
  if (vanilla.kind === "known") {
    exeNames = [...vanillaRootNames].filter((n) => n.endsWith(".exe"));
  } else {
    try {
      exeNames = (await fsp.readdir(gameDir)).filter((n) => n.toLowerCase().endsWith(".exe"));
    } catch {
      exeNames = [];
    }
  }
  if (facts.executable !== undefined && !facts.executable.includes("/") && !facts.executable.includes("\\")) {
    exeNames.push(facts.executable);
  }
  // What Play starts: the script extender's loader, and the game executable it
  // (or Play, for a game whose extender patches the exe) starts. Only these can
  // block; see decideBinaryImports.
  const scriptExtender = scriptExtenderFor(facts.gameId);
  const started = [
    ...(scriptExtender !== undefined ? [scriptExtender.loader] : []),
    ...(facts.executable !== undefined && !facts.executable.includes("/") && !facts.executable.includes("\\")
      ? [facts.executable]
      : []),
  ];
  if (scriptExtender !== undefined) exeNames.push(scriptExtender.loader);
  report.imports = await probeImportMismatches({ gameDir, exeNames, vanillaRootNames });
  report.checks.push(
    decideBinaryImports({
      gameName: facts.gameName,
      checked: report.imports.checked,
      findings: report.imports.findings,
      started,
      unreadable: report.imports.unreadable,
    }),
  );

  const ini = await findIniLeftovers({ ...facts, ...settings }, gameDir);
  report.checks.push(decideIniLeftovers({ gameName: facts.gameName, defaultsFile: ini.defaultsFile, leftovers: ini.leftovers }));

  if (options.scanFolder) {
    report.folder = await scanGameFolder({
      gameDir,
      ...(facts.keepPlayerSettings === true ? { keepPlayerSettings: true } : {}),
      ...((facts.generatedFolders?.length ?? 0) > 0 ? { generatedFolders: facts.generatedFolders } : {}),
      ...(settings.localGameDir !== undefined ? { localGameDir: settings.localGameDir } : {}),
      declared: facts.declared,
      ...(facts.executable !== undefined ? { executable: facts.executable } : {}),
      vanilla,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    report.checks.push(decideGameFolder({ gameName: facts.gameName, scan: report.folder, executable: facts.executable }));
    report.checks.push(decideFolderCase({ gameName: facts.gameName, scan: report.folder }));
  }

  logEnvironmentReport(report, options.context, Date.now() - startedAt);
  return report;
}

/** One line per check with its evidence, then the folder and import detail. */
export function logEnvironmentReport(report: EnvironmentReport, context: string, elapsedMs?: number): void {
  for (const c of report.checks) {
    // `info` is a check with something to read and nothing wrong, so it logs
    // like `ok` — a support log that shouts about a healthy folder trains
    // people to skip the lines that matter.
    ehLog(c.status === "ok" || c.status === "info" ? "info" : "warn", "environment.check", {
      context,
      gameId: report.gameId,
      id: c.id,
      status: c.status,
      title: c.title,
      lines: c.lines,
      steps: c.steps,
    });
  }
  if (report.winePrefix !== undefined) {
    const p = report.winePrefix;
    const allShared = p.gameStarted === true && p.folders.length > 0 && p.folders.every((f) => f.state === "shared");
    ehLog(allShared ? "info" : "warn", "environment.wine-prefix", {
      context,
      host: p.host,
      looked: p.looked,
      candidates: p.candidates,
      game: p.game === undefined ? undefined : { source: p.game.source, prefix: p.game.linuxPath ?? p.game.reached, driveC: p.game.driveC },
      unresolved: p.unresolved,
      vortexUserDir: p.vortexUserDir,
      gameUserDir: p.gameUserDir,
      gameStarted: p.gameStarted,
      folders: p.folders,
    });
  }
  if (report.imports !== undefined) {
    ehLog(report.imports.findings.length > 0 ? "warn" : "info", "environment.imports", {
      context,
      checked: report.imports.checked,
      findings: report.imports.findings,
      unreadable: report.imports.unreadable,
    });
  }
  if (report.folder !== undefined) {
    const { report: f } = report.folder;
    ehLog(f.unmanaged.length > 0 || f.vanilla.kind === "unknown" ? "warn" : "info", "environment.game-folder", {
      context,
      gameDir: report.gameDir,
      vanilla: f.vanilla,
      counts: f.counts,
      deployedCount: report.folder.deployedCount,
      manifests: report.folder.manifests,
      creationSources: report.folder.creationSources,
      toolDlls: report.folder.toolDlls,
      linkedDirs: report.folder.linkedDirs,
      unmanaged: f.unmanaged.length,
      groups: groupEntries(f.unmanaged).slice(0, 60),
      unmanagedSample: f.unmanaged.slice(0, 400).map((e) => e.path),
      vanillaMissing: f.vanillaMissing.slice(0, 100),
      vanillaMissingCount: f.vanillaMissing.length,
      vanillaSizeMismatch: f.vanillaSizeMismatch.slice(0, 100),
      unreadable: report.folder.unreadable.slice(0, 50),
    });
  }
  ehLog("info", "environment.preflight.done", {
    context,
    gameId: report.gameId,
    gameDir: report.gameDir,
    store: report.store,
    executable: report.executable,
    verdicts: Object.fromEntries(report.checks.map((c) => [c.id, c.status])),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  });
}
