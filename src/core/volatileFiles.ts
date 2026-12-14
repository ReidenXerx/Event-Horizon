/**
 * Files that cannot be verified because nothing installs them.
 *
 * ─── THE PROBLEM ───────────────────────────────────────────────────────────
 * Verification asks "are the bytes in this mod's staging folder the bytes the
 * curator had?". For almost every file that is a fair question. For a handful
 * it is not: the game writes them at runtime, or Windows Explorer writes them
 * when someone opens the folder. Their contents depend on how long the curator
 * played, not on what they installed, so they differ on EVERY machine and can
 * never be made to match by reinstalling.
 *
 * A real 1755-mod install showed the cost. `SKSE/Plugins/BugFixesSSE.log` was
 * 460 bytes for the curator and 462 for the user — two bytes of a log the SKSE
 * plugin appends to when Skyrim starts. That one difference failed the mod's
 * verification, which sent it to the repair path, which correctly declined to
 * touch a mod the journal did not record installing (NS-2) and reported it as
 * unrepairable. Seven mods were flagged that way, all healthy, all for the
 * same reason.
 *
 * ─── WHY THIS LIST IS SHORT ────────────────────────────────────────────────
 * NS-1 makes precision the goal, and every exclusion is verification given up.
 * So the list was not guessed from what sounds volatile — it was read off a
 * real 354,819-file capture, and two obvious-looking guesses were WRONG:
 *
 *  - `.bak` and `.old` are SHIPPED CONTENT. That capture had 18 `.bak` files
 *    including `00000D63.NIF.bak` and `settings.ini.bak`, and one `.old`
 *    under DynamicStringDistributor — all authored by mod makers, all things a
 *    user should get byte-for-byte.
 *  - `.0` `.1` `.2` `.3` are not rotated logs. Nemesis ships nine of them
 *    under `Nemesis_Engine/Lib/test/` — OpenSSL CA hash files and cfgparser
 *    fixtures. Excluding numbered extensions would have stopped verifying
 *    real content in a mod whose correctness matters a great deal.
 *
 * What survived is only what the CURATOR'S MACHINE, not the mod author,
 * produced.
 *
 * ─── WHY IT IS NOT PER-GAME ────────────────────────────────────────────────
 * The rules are shaped by the runtime and the OS, not by the title: SKSE and
 * F4SE plugins both write `.log` beside themselves, and Windows writes
 * `Thumbs.db` into any folder with images whether it belongs to Skyrim or
 * Fallout 4. A per-game path list would need maintaining per game and would
 * still have missed `textures/aatj/armor/debug.log`, which is a runtime log
 * nowhere near `SKSE/Plugins/`. One rule that holds for every supported game
 * is both shorter and more complete than four that do not.
 *
 * ─── BOTH SIDES, AND OLD PACKAGES ──────────────────────────────────────────
 * Used by the BUILD, so new packages never record these, and by VERIFY, so
 * packages already in testers' hands stop reporting them. That second half is
 * what makes this fix land without a repack.
 */

import { basenameOf } from "./paths";

/**
 * Why a path was excluded. Carried into the log so an exclusion is visible
 * rather than a silent hole in what was checked.
 */
export type VolatileReason =
  /** A log the game, a script extender, or an SKSE/F4SE plugin appends to. */
  | "runtime-log"
  /** Windows Explorer's thumbnail cache. */
  | "windows-thumbnail-cache"
  /** Windows folder-view metadata. */
  | "windows-folder-metadata"
  /** macOS Finder metadata, which reaches Windows inside archives. */
  | "macos-finder-metadata"
  /**
   * Event Horizon's own case-detection probe.
   *
   * `detectCaseSensitivity` writes one of these into the directory it is
   * asking about and removes it immediately — but the removal can fail (a
   * filter driver holding the handle), and a curator who rebuilt afterwards
   * would capture it into the manifest and ship a file no archive can ever
   * produce, giving every user a permanent `missingFiles` entry.
   */
  | "eh-case-probe"
  /**
   * An address-resolution trace a script-extender plugin writes beside itself
   * each time the game starts (`F4SE/Plugins/BastionRD.trace`: lines like
   * `1546751 0xD60440 offset=0x921 result=0xD60D61 slot=og source=variant`).
   * Measured 2026-09-26: the only two `.trace` files in every staging folder on
   * the curator's machine, both last written during a game session, both
   * failing a tester's Ivy 1.0.35 verification.
   */
  | "runtime-trace"
  /**
   * State a script-extender plugin keeps beside itself and rewrites every
   * session: `F4SE/Plugins/BetterConsole.mem` is Better Console's console
   * history. The archive ships an initial one, so a player always has the
   * file; its contents are whatever the last session typed. Measured
   * 2026-10-04 on Ivy 1.0.39: the build's only unexplained file for the mod.
   */
  | "runtime-state"
  /** A file the curator declared generated for each machine (`externalMods[id].volatileFiles`). */
  | "curator-declared";

/** Filenames that are written by the OS, never by a mod. Compared lowercased. */
const OS_ARTIFACTS: ReadonlyMap<string, VolatileReason> = new Map([
  ["thumbs.db", "windows-thumbnail-cache"],
  ["ehthumbs.db", "windows-thumbnail-cache"],
  ["desktop.ini", "windows-folder-metadata"],
  [".ds_store", "macos-finder-metadata"],
]);

/**
 * Why this path cannot be verified, or `undefined` when it can.
 *
 * `relPath` is relative to the mod's staging root, with either separator.
 */
/** Ours, by construction, and never content. See `eh-case-probe`. */
const EH_PROBE = /^ehcaseprobe-[a-z0-9]+\.tmp$/;

/**
 * ─── FILES A CURATOR DECLARED, PER MOD ─────────────────────────────────────
 * A mod that GENERATES a file for one machine is the curator's knowledge, not
 * a rule for every game: Addictol 1.7.1 ships `F4SE/Plugins/Addictol_SNCT.ini`
 * empty and fills it at runtime for the load order, and Ivy Rev 13 told a
 * player (leadsheet, 2026-10-08) Addictol "could not be reproduced". Owner,
 * 2026-10-09: a per-mod list in the collection config, not names hard-coded
 * here (`externalMods[id].volatileFiles`, carried as `state.volatileFiles`).
 *
 * PER MOD, passed by whoever checks that mod. 0.2.61 held one set for every
 * mod, and Meridia showed why that is wrong: four of its mods ship
 * `SKSE/Plugins/OBody_presetDistributionConfig.json`, one of them the
 * curator's tuned copy, and declaring the path generated for GT Softbody
 * would have stopped all four shipping it.
 */
export type DeclaredVolatile = ReadonlySet<string>;

/** How a declared path is compared: forward slashes, lowercased, no leading "./" or "/". */
export function declaredKey(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "").toLowerCase();
}

/** A declared generated folder as written: forward slashes, no leading "./" or "/", no trailing "/". Case kept. */
export function generatedFolderKey(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
}

/**
 * Where the mods' declared generated folders sit in the game folder, as
 * lower-case prefixes ending in "/" (`data/celloffsets/`). A mod deploys into
 * `Data` unless its type says otherwise; `dinput` deploys into the game root.
 * Any other type's root is not known here, so its folders are left out: the
 * scan then offers them for cleaning, as it did before the key existed.
 */
export function generatedFolderPrefixes(
  mods: ReadonlyArray<{ state?: { modType?: string; generatedFolders?: string[] } }> | undefined,
): string[] {
  const out = new Set<string>();
  // Tolerant of a manifest without a mod list: the install gate must never
  // fail its own check over a key this only reads.
  for (const m of mods ?? []) {
    const type = m.state?.modType;
    const root = type === undefined || type === "" ? "data/" : type === "dinput" ? "" : undefined;
    if (root === undefined) continue;
    for (const f of m.state?.generatedFolders ?? []) {
      const key = generatedFolderKey(f).toLowerCase();
      if (key.length > 0) out.add(`${root}${key}/`);
    }
  }
  return [...out];
}

/** One mod's declared list as compared, or undefined when it declares none. */
export function declaredSet(paths: readonly string[] | undefined): DeclaredVolatile | undefined {
  if (paths === undefined || paths.length === 0) return undefined;
  return new Set(paths.map(declaredKey).filter((k) => k.length > 0));
}

/**
 * What a check of a PLAYER's install leaves out for one mod: its generated
 * files (`volatileFiles`) and its player settings (`playerSettingsFiles`,
 * shipped like any file but changed by the player in a game menu, the per-mod
 * twin of MCM's settings: Meridia - Handheld Settings' SPS_User.ini). The
 * build side uses the same set for the staging-set hash, so both agree.
 */
export function judgeSkipSet(
  state: { volatileFiles?: string[]; playerSettingsFiles?: string[] } | undefined,
): DeclaredVolatile | undefined {
  return declaredSet([...(state?.volatileFiles ?? []), ...(state?.playerSettingsFiles ?? [])]);
}

/** {@link judgeSkipSet} of the manifest mod with this compareKey. */
export function judgeSkipFor(
  mods: ReadonlyArray<{ compareKey: string; state?: { volatileFiles?: string[]; playerSettingsFiles?: string[] } }>,
  compareKey: string,
): DeclaredVolatile | undefined {
  return judgeSkipSet(mods.find((m) => m.compareKey === compareKey)?.state);
}

/** The declared list of the manifest mod with this compareKey. */
export function declaredFor(
  mods: ReadonlyArray<{ compareKey: string; state?: { volatileFiles?: string[] } }>,
  compareKey: string,
): DeclaredVolatile | undefined {
  return declaredSet(mods.find((m) => m.compareKey === compareKey)?.state?.volatileFiles);
}

/** A file directly inside SKSE/F4SE/NVSE/FOSE/OBSE `Plugins`, from the mod's root. */
const SCRIPT_EXTENDER_PLUGINS = /^(?:data\/)?(?:skse|f4se|nvse|fose|obse)\/plugins\/[^/]+$/i;

export function volatileReason(relPath: string, declared?: DeclaredVolatile): VolatileReason | undefined {
  // Separator-agnostic: staging paths arrive with "/" from the manifest and
  // "\" from a Windows walk, and a rule that only matches one of them is a
  // rule that works on the build side and not the install side.
  /**
   * Lowercased UNCONDITIONALLY, unlike a path comparison.
   *
   * This is name recognition, not identity: `THUMBS.DB` on a case-sensitive
   * filesystem is a different file from `Thumbs.db`, and it is still Windows
   * Explorer's thumbnail cache. The question here is "what KIND of file is
   * this", which has the same answer on every platform.
   */
  const name = basenameOf(relPath).toLowerCase();
  if (name.length === 0) return undefined;

  const osArtifact = OS_ARTIFACTS.get(name);
  if (osArtifact !== undefined) return osArtifact;

  /**
   * `.log` ANYWHERE, not only under `SKSE/Plugins`.
   *
   * The scope is deliberate and it is the one place this list is broad. A
   * `.log` inside a mod's staging folder is written by something that ran, and
   * a mod author shipping documentation does not name it `.log` — they name it
   * `readme.txt`. Against the real capture this excluded 7 files out of
   * 354,819, every one of them a runtime log.
   */
  if (name.endsWith(".log")) return "runtime-log";
  /**
   * `.trace` only where the evidence is: directly in a script extender's
   * `Plugins` folder. Narrower than `.log` on purpose (NS-1): nothing else here
   * has shown a runtime `.trace`, so nothing else gives up verification.
   */
  if (name.endsWith(".trace") && SCRIPT_EXTENDER_PLUGINS.test(relPath.replace(/\\/g, "/"))) return "runtime-trace";
  /** Same scope as `.trace`: directly in a script extender's `Plugins` folder, where the evidence is. */
  if (name.endsWith(".mem") && SCRIPT_EXTENDER_PLUGINS.test(relPath.replace(/\\/g, "/"))) return "runtime-state";

  if (EH_PROBE.test(name)) return "eh-case-probe";

  if (declared !== undefined && declared.has(declaredKey(relPath))) return "curator-declared";

  return undefined;
}

/**
 * MCM's player settings: `MCM/Settings/<mod>.ini`, `MCM/Settings/Keybinds.json`
 * and MCM Helper's `MCM/Config/<mod>/settings.ini`, with or without `Data/`.
 *
 * NOT volatile: a curator's tuned settings ship in bundles and mirrors like
 * any file. Only judging a player's install skips them (see skipsVerification).
 */
export function isPlayerSettingsFile(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/").toLowerCase();
  return /(^|\/)mcm\/(settings\/[^/]+\.(ini|json)|config\/[^/]+\/settings\.ini)$/.test(p);
}

/**
 * Files a check of the PLAYER's install does not judge: what a runtime writes,
 * plus MCM's player settings and keybinds. A mod that ships its own copy gets
 * the player's in-game edits through the hardlink, and a changed copy is the
 * player's choice, never damage to repair (alasdairn, Ivy, 2026-10-06: every
 * update wiped his keybinds; owner poll).
 */
export function skipsVerification(relPath: string, declared?: DeclaredVolatile): boolean {
  return isVolatileFile(relPath, declared) || isPlayerSettingsFile(relPath);
}

/**
 * True when this path is written by the runtime or the OS, not by a mod, or
 * the curator declared it generated for this mod (`declared`).
 */
export function isVolatileFile(relPath: string, declared?: DeclaredVolatile): boolean {
  return volatileReason(relPath, declared) !== undefined;
}
