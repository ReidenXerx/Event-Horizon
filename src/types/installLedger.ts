/**
 * Install ledger — on-disk receipt schema (Phase 3 slice 5b).
 *
 * The ledger is the SINGLE source of truth for "did Event Horizon
 * install this collection on this machine, and which mods did it put
 * there?" Receipts live at:
 *
 *   <appData>/Vortex/event-horizon/installs/<package.id>.json
 *
 * One file per collection package id. Re-installs of the same
 * `package.id` (any version) overwrite the file — only the most
 * recent install of a given collection is tracked.
 *
 * The receipt is the input the action handler reads to populate
 * `UserSideState.previousInstall` and to tag
 * `UserSideState.installedMods[].eventHorizonInstall`. The install
 * driver writes it after a successful install completes.
 *
 * Specs:
 *  - business behavior:  docs/business/INSTALL_LEDGER.md
 *  - lineage policy:     docs/business/INSTALL_PLAN_SCHEMA.md
 *  - design rationale:   docs/PROPOSAL_INSTALLER.md "decision log" entry
 *                        2026-04-27 ("Cross-release lineage via install
 *                        ledger, not Vortex attributes")
 *
 * INVARIANTS:
 *  - This file is type-only. No runtime code. The runtime CRUD lives
 *    in `src/core/installLedger.ts`.
 *  - `packageId` is the manifest's `package.id` at install time.
 *  - `installedAt` is ISO-8601 UTC.
 *  - All `compareKey` strings on `mods[]` mirror what
 *    `manifest.mods[i].compareKey` was at install time. They are the
 *    only authority the resolver uses for orphan detection.
 *  - We NEVER trust Vortex mod attributes for lineage; the receipt is
 *    the only source.
 *  - Schema is additive: future v1.x revisions add fields, never
 *    rename or remove. Breaking changes bump
 *    {@link InstallLedgerSchemaVersion}.
 */

import type { SupportedGameId } from "./ehcoll";
import type { FomodReplayMode } from "../core/installer/fomodReplayMode";

/**
 * Schema version. Bumped only on breaking changes; additive field
 * changes leave this at 1.
 */
export const INSTALL_LEDGER_SCHEMA_VERSION = 1 as const;
export type InstallLedgerSchemaVersion =
  typeof INSTALL_LEDGER_SCHEMA_VERSION;

/**
 * The full on-disk shape. Written by the install driver, read by the
 * userState builder.
 */
export type InstallReceipt = {
  schemaVersion: InstallLedgerSchemaVersion;
  /** Mirrors `manifest.package.id` at install time. UUIDv4. */
  packageId: string;
  /** Mirrors `manifest.package.version` at install time. Semver. */
  packageVersion: string;
  /** Mirrors `manifest.package.name` at install time. UI-only. */
  packageName: string;
  /** Mirrors `manifest.game.id` at install time. */
  gameId: SupportedGameId;
  /** ISO-8601 UTC of when the install completed. */
  installedAt: string;
  /**
   * The Vortex profile id the install lives in. For `current-profile`
   * mode this is the user's active profile at install time; for
   * `fresh-profile` mode it's the new profile the driver created.
   */
  vortexProfileId: string;
  /** UI-only display name of the profile. */
  vortexProfileName: string;
  /**
   * Which mode the driver used. Surfaced for the eventual UI's
   * "installed collections" view ("this collection lives in profile X
   * because we created it for the install").
   */
  installTargetMode: InstallTargetMode;
  /**
   * How the curator's FOMOD answers were replayed on this run.
   *
   * Recorded because the receipt stores the RESULT of an install and not the
   * answers that produced it — `stagingSetHash` alone cannot distinguish "the
   * curator's build" from "the curator's build with two boxes unticked". Under
   * `"supervised"` the user could change any answer, so this field is the only
   * trace that a difference from the collection may be deliberate rather than
   * corruption.
   *
   * It matters most when healing: the Doctor diagnoses against this receipt but
   * repairs from the manifest, so a heal restores the curator's answer over the
   * user's. This is what lets it say so first.
   *
   * Optional and additive: receipts written before the question was asked do
   * not have it, and absent means "not recorded", never "silent".
   */
  fomodReplayMode?: FomodReplayMode;
  /**
   * Installed on a game version other than the collection's, with the
   * player's acknowledgement (owner poll, 2026-09-22: a soft block).
   *
   * Recorded so a later report, the Doctor, or the player themselves can see
   * that a problem may be the version rather than the install. Absent means
   * the versions matched, or the receipt predates the field.
   */
  installedOnMismatchedVersion?: { required: string; installed: string };
  /**
   * How this collection's script-extender plugins were judged for THIS
   * machine's game, at install time.
   *
   * The same judgement the version check makes, recorded because the package
   * may be gone later: the dashboard reads it to say "236 of 236 plugins load
   * on your game" without opening a 65 GB archive. Counts only — the names
   * live in the package, and a stale name list would be worse than none.
   *
   * Absent on receipts written before this, and on packages that carry no
   * plugin data. Absent is "not recorded", never "none".
   */
  nativePluginSummary?: {
    loads: number;
    unverified: number;
    cannotLoad: number;
    unknown: number;
    /**
     * The game these counts were judged against.
     *
     * Without it the verdict cannot be invalidated: a Fallout 4 player
     * installs on 1.10.163, Steam updates them to the next-gen 1.10.984 —
     * which flips the script extender from asking each plugin to reading
     * the declared block — and the dashboard keeps asserting the old counts
     * forever, because nothing can tell that they describe a game that is
     * no longer installed. Absent on receipts written before this; the
     * reader then shows the counts without claiming they are current.
     */
    judgedFor?: { version: string; store?: string };
  };
  /**
   * Per-mod install records. One entry per mod the driver put on
   * disk for this collection release. The list is the resolver's
   * orphan-detection key set.
   */
  mods: InstallReceiptMod[];
  /**
   * Slice 6c — Mod rule + LoadOrder application summary.
   *
   * Optional and additive: receipts written before slice 6c shipped
   * will not have it. Consumers must default to a zero-value record
   * when missing. Used by the post-install summary screen and as a
   * provenance trail when the user later asks "did the collection's
   * rules actually get applied on my machine?"
   */
  rulesApplication?: RulesApplicationReceipt;
  /**
   * Game INI settings written for this release, and the record that they
   * WERE written.
   *
   * Load-bearing beyond reporting: the collection states a starting
   * configuration once, on install or update, and never re-asserts it. The
   * user is free to change any of it afterwards, and a second apply would
   * silently undo that. So this entry's presence for a given
   * `packageVersion` is what stops it happening twice.
   *
   * Optional and additive: receipts written before game INI capture existed
   * do not have it, and absent means "never applied".
   */
  gameIniApplication?: GameIniApplicationReceipt;
  /**
   * Finishing steps this install did NOT perform, by name.
   *
   * Present only when the user pressed Stop after the deploy — the point of no
   * return, past which the run stops WRITING but still finishes its
   * bookkeeping. Without this the receipt is a flat claim that the collection
   * is installed at this version, and the Doctor, the Collections page and
   * every later upgrade read a complete healthy install whose plugin order was
   * never pinned and whose ESL flags were never restored. The only place that
   * knew was a notice on a screen the user has since closed.
   *
   * A receipt is a claim; a claim with unperformed steps behind it should say
   * so where the claim lives.
   */
  finishingSkipped?: string[];
  /**
   * Mods this install could NOT put on disk, and why.
   *
   * Its presence makes the receipt a PARTIAL claim: "this collection is
   * installed at this version, except these". Absent means the reproduction
   * was complete.
   *
   * ─── WHY A PARTIAL RECEIPT EXISTS AT ALL ───────────────────────────────
   * A failed mod used to mean NO receipt, on the reasoning that a receipt
   * asserts the collection IS installed and cross-release lineage is built on
   * that claim. The reasoning is right and the consequence was not: a real
   * tester run installed 978 of 979 mods, deployed them, applied and re-pinned
   * the plugin order to zero drift — and then recorded nothing. Those 978 mods
   * had no provenance, so "Uninstall this collection" could not find them
   * (NS-2), the next run forked another profile, and Doctor had nothing to
   * read.
   *
   * The old failure message told the user to "source the missing ones and run
   * this again to finish", which assumes every failure is sourceable. That
   * one was not: the mod's FOMOD required a plugin to be ACTIVE, and plugins
   * only become active when the plugin order is written at the very end — so
   * the same mod failed at the same point on every re-run, forever.
   *
   * Recording what IS installed is the honest claim, and it is the one that
   * lets a retry resume rather than start over.
   */
  failedMods?: InstallReceiptFailedMod[];
  /**
   * Light ("ESL") flags this install CHANGED, and what they were before.
   *
   * The ESL repair is the only step in the whole install that rewrites bytes
   * inside the user's game folder, and under hardlink deployment those bytes
   * belong to the owning mod's staging folder — which, on a machine that
   * already owns the mods, is a mod Event Horizon did not install. It is
   * permanent, it applies across all of that user's profiles, and it survives
   * a purge.
   *
   * It is not something we can simply refuse to do: the flag must be right or
   * the game will not start, and reproducing the curator's setup is the whole
   * product (NS-1). What was missing is the ability to UNDO it. Recording the
   * prior value makes the change recoverable and makes the log able to answer
   * "what did this tool change in my game folder".
   */
  pluginFlagChanges?: PluginFlagChangeReceipt[];
  /**
   * Slice 6d — LOOT userlist application summary.
   *
   * Optional and additive: receipts written before slice 6d shipped
   * will not have it. Consumers must default to a zero-value record
   * when missing. The values mirror the
   * `ApplyUserlistResult` returned by `applyUserlist`, with
   * `skippedUserlistEntries` carrying verbose actionable reasons
   * (Vortex's reducer ignored our dispatch, action contract changed,
   * etc.) so the user (and our error reports) can audit which rules
   * landed.
   *
   * Plugin rules are dispatched additively (the reducer dedupes, see
   * `applyUserlist.ts`'s "Conflict policy" header), so this struct
   * does NOT carry an `overwrittenUserlistRuleCount`. The only
   * collection-wins overwrites are at the plugin-group level —
   * tracked separately as `overwrittenGroupAssignmentCount`.
   */
  userlistApplication?: UserlistApplicationReceipt;
  /**
   * Slice 7 — Per-mod file integrity verification summary.
   *
   * Optional and additive: receipts written before slice 7 shipped
   * will not have it. Consumers must default to `[]` when missing.
   *
   * One entry per installed mod that the driver attempted to verify
   * against the curator's `stagingFiles` snapshot from the manifest.
   * Entries with `kind === "skip"` are still recorded — they form
   * the audit trail for "we tried but the manifest didn't carry
   * verification data for this mod" cases (e.g. mod added by the
   * curator before slice 7's verification level was wired).
   *
   * Re-installs (one retry attempt per failing mod) collapse into a
   * single entry whose `kind` reflects the FINAL outcome, with the
   * intermediate failure recorded under `retryAttempted: true`.
   * This keeps the receipt's row count == installed mod count
   * regardless of how many recovery cycles ran.
   */
  verifications?: ModVerificationReceipt[];
  /**
   * The Nexus collection revision this install came from, when the package was
   * a file Vortex downloaded from a collection page (the website's Install, or
   * Event Horizon's own Update).
   *
   * Absent for every other install: a package picked from disk or fetched from
   * a mod page carries no revision, and a revision guessed from dates would
   * offer "updates" to the version the player already has. Absent means no
   * update check, which is the owner's decision (2026-09-16), not a gap.
   */
  nexusCollection?: InstallReceiptNexusCollection;

  /**
   * INI tweaks THIS collection switched on, as (compareKey, tweak file).
   *
   * Recorded so a later revision can switch them back off. Applying tweaks is
   * additive by design — a collection must never untick something the user
   * enabled on their own mods — and the only thing that made unticking unsafe
   * was not knowing whose tick it was. This is that record, and nothing
   * outside it is ever reversed (NS-2).
   *
   * It matters because an INI tweak is the most invisible thing a collection
   * ships: no file in the mod list, no plugin count, just a game that behaves
   * differently. A curator who drops a performance preset between revisions
   * would otherwise leave it merged into the player's INI at every deploy,
   * for good.
   *
   * Absent on receipts written before this existed, and absent means unknown —
   * nothing is unticked on the strength of it.
   */
  iniTweaks?: { compareKey: string; tweak: string }[];
  /**
   * The player's own mods (Vortex ids) this run switched on because the player
   * chose to carry them from the previous revision's profile.
   *
   * The Doctor's "Mods not in the collection" check flagged exactly these, and
   * Repair all switched them off again (deer_butt, Ivy Rev 39 -> 40,
   * 2026-12-13). Dudu, 2026-12-13: the Doctor accepts carried mods. Absent on
   * older receipts and when nothing was carried.
   */
  playerModsCarried?: string[];
  /**
   * Mods Event Horizon installed for an EARLIER revision of this collection
   * that the current revision no longer ships.
   *
   * The receipt is one file per collection, rewritten on every update, and
   * `mods` describes only the revision just installed. A mod the curator
   * dropped therefore fell out of the only record that could prove Event
   * Horizon put it there. It stayed in the player's mod pool (an update never
   * deletes, NS-2) with no provenance left, so "Uninstall this collection" could
   * remove only the latest revision's mods, and a player who had followed the
   * collection for twenty revisions kept every mod ever dropped.
   *
   * Carried forward from receipt to receipt, so a mod dropped five revisions
   * ago is still known to be ours. Only mods PROVEN ours (`ownership:
   * "installed"`) are ever carried. Absent on receipts written before this
   * existed, and absent means "not recorded": nothing is removed on the
   * strength of it.
   */
  retiredMods?: InstallReceiptRetiredMod[];
  /**
   * The game version this release was built for, and how strictly it holds.
   *
   * Read by Play, which stops before starting a game that no longer matches.
   * Steam updates a game on its own, and a script extender built for the old
   * executable then exits without a word: a player's F4SE exited with code 1
   * right after Steam moved Fallout 4 to next-gen (2026-09-16). Absent on
   * receipts written before this field existed and when the build could not
   * detect a version; Play checks nothing then.
   */
  gameVersion?: InstallReceiptGameVersion;
};

/** One mod in `InstallReceipt.retiredMods`: installed by us, dropped by the curator since. */
export type InstallReceiptRetiredMod = {
  /** Vortex's id for the mod in the pool. */
  vortexModId: string;
  /** Its identity in the revision that last shipped it. */
  compareKey: string;
  /** Display name, for the uninstall list. */
  name: string;
  /** The collection version whose update dropped it. */
  retiredInVersion: string;
  /**
   * The mod's Vortex `installTime` when it retired, as ISO text. Vortex reuses
   * mod ids, so the uninstall removes the mod only while this still matches;
   * absent means the installation cannot be told apart, and it is left alone.
   */
  installTime?: string;
};

/** What `InstallReceipt.gameVersion` records: the manifest's requirement at install time. */
export type InstallReceiptGameVersion = {
  /** `manifest.game.version`, e.g. "1.10.163.0". */
  required: string;
  /** `manifest.game.versionPolicy`. */
  policy: "exact" | "minimum";
};

/**
 * Which Nexus collection revision a package was downloaded as, read from
 * Vortex's download record (`modInfo.nexus.ids`) at the end of the install.
 */
export type InstallReceiptNexusCollection = {
  /** The short code in the collection's address, e.g. "tumkz9". */
  slug: string;
  revisionNumber: number;
  /** Nexus's name for the game's site, e.g. "fallout4". */
  gameDomain: string;
  collectionId?: number;
};

/**
 * On-disk summary of what `applyModRules` + `applyLoadOrder` did. The
 * driver writes this at receipt time; the post-install summary surfaces
 * it. None of the fields drive future-release resolution — they exist
 * purely so the user (and our error reports) can audit slice 6c
 * outcomes after the fact.
 *
 * INVARIANT: this struct describes the *attempted* application, not
 * the current Vortex state. Re-running LOOT or the user dragging
 * plugins around in Vortex's UI does NOT update the receipt; the
 * receipt is a write-once record of what we dispatched.
 */
export type RulesApplicationReceipt = {
  /** Mod rules from the manifest the driver successfully dispatched. */
  appliedRuleCount: number;
  /**
   * Pre-existing user rules the driver removed because of the
   * collection-wins conflict policy. UI-only; surfaced so the user
   * understands why their custom rules may have changed.
   */
  overwrittenUserRuleCount: number;
  /**
   * Rules the driver could not apply (unresolvable compareKey,
   * curator-ignored, Vortex rejected dispatch). Each carries a
   * short reason for the post-install report.
   */
  skippedRules: ReceiptSkippedRule[];
  /** LoadOrder entries the driver successfully dispatched. */
  appliedLoadOrderCount: number;
  /** LoadOrder entries the driver dropped (unresolved compareKey). */
  skippedLoadOrderEntries: ReceiptSkippedLoadOrderEntry[];
  /**
   * Snapshot of the plugins.txt order we wrote at install time.
   * Used for the drift-detection helper that surfaces "your current
   * plugin order does not match what this collection installed" in
   * the post-install summary. Empty when the install was current-
   * profile-mode and we did not write plugins.txt, or when the game
   * does not use plugins.txt.
   */
  /**
   * The curator's plugin order, as shipped in the manifest.
   *
   * Recorded on every install and, as of today, READ BY NOTHING. Two comments
   * described it as feeding drift detection and the post-install summary;
   * neither was built. It is left in place because it is the one record of
   * what the order was SUPPOSED to be, and comparing it against the user's
   * actual plugins.txt after deploy is the check that would tell them whether
   * the collection reproduced their load order or merely something LOOT found
   * acceptable. That comparison does not exist yet.
   */
  baselinePluginOrder: ReceiptPluginEntry[];
  /**
   * The header bit `baselinePluginOrder[].light` was read from, copied from
   * the package's `plugins.lightFlagBit`. Absent on receipts whose package
   * predates it: those values came from 0x200, which is not Starfield's light
   * bit, so Doctor neither judges nor restores them there.
   */
  baselineLightFlagBit?: number;
};

/**
 * On-disk summary of what `applyUserlist` did. Same audit-trail role
 * as `RulesApplicationReceipt` but for the LOOT userlist (plugin-to-
 * plugin rules + groups).
 *
 * Same write-once invariant: this struct describes the dispatches we
 * issued at install time, not the current state. Subsequent user
 * edits to userlist (drag-drop in Plugins tab, manual `userlist.yaml`
 * edits, etc.) do NOT update this record.
 */
export type UserlistApplicationReceipt = {
  /** ADD_USERLIST_RULE dispatches we verified landed in state. */
  appliedRuleCount: number;
  /** SET_PLUGIN_GROUP dispatches we verified landed in state. */
  appliedGroupAssignmentCount: number;
  /**
   * SET_PLUGIN_GROUP dispatches that overwrote a different
   * pre-existing user group assignment for the same plugin. Subset
   * of `appliedGroupAssignmentCount` (not in addition to it).
   */
  overwrittenGroupAssignmentCount: number;
  /** ADD_PLUGIN_GROUP dispatches that created a new group. */
  appliedNewGroupCount: number;
  /** ADD_GROUP_RULE dispatches we verified landed in state. */
  appliedGroupRuleCount: number;
  /**
   * Manifest userlist entries we couldn't apply, with a verbose
   * actionable reason. See `SkippedUserlistEntry` in
   * `applyUserlist.ts` for shape semantics.
   */
  skippedUserlistEntries: ReceiptSkippedUserlistEntry[];
};

export type ReceiptSkippedUserlistEntry = {
  /** What kind of manifest entry we were trying to apply. */
  kind:
    | "plugin-rule"
    | "plugin-group"
    | "group-definition"
    | "group-rule";
  /** Human-readable identifier (plugin or group name). */
  subject: string;
  /** Optional: rule kind for plugin rules. */
  ruleKind?: "after" | "req" | "inc";
  /** Optional: reference (other plugin / other group) for plugin and group rules. */
  reference?: string;
  /** Verbose actionable explanation. */
  reason: string;
};

export type ReceiptSkippedRule = {
  ruleType: string;
  source: string;
  reference: string;
  reason: string;
};

export type ReceiptSkippedLoadOrderEntry = {
  compareKey: string;
  pos: number;
  reason: string;
};

export type ReceiptPluginEntry = {
  name: string;
  enabled: boolean;
  /**
   * The curator's ESL / "light" flag, when the package recorded one.
   *
   * Carried so Doctor can tell whether the flags are STILL right. The flag
   * lives in the plugin file's header, and under copy deployment a Vortex
   * purge rewrites those files from staging — silently undoing the repair.
   * With 1421 of 1607 plugins light on a real profile, losing them puts the
   * setup hundreds of plugins over the 254 limit and the game stops starting.
   *
   * Absent means the package recorded nothing, never "not light".
   */
  light?: boolean;
};

/**
 * On-disk per-mod verification record. The driver writes one of
 * these for every mod in `installedMods` (and never for skipped /
 * carried mods — those weren't installed by this run, so verifying
 * them would conflate "did Vortex truncate during this install"
 * with "is the user's mod folder still pristine months later").
 *
 * `kind === "ok"` ⇒ everything matched. `verifiedFileCount` is the
 *   number of files we cross-referenced. `extraFileCount` (always
 *   ≥ 0) reports user-side files outside the manifest's snapshot —
 *   informational, not a problem (FOMOD divergence, mod version
 *   drift, etc.).
 *
 * `kind === "skip"` ⇒ we did not run the comparison. `reason` says
 *   why (manifest had no stagingFiles for this mod, or
 *   verificationLevel="none").
 *
 * `kind === "fail"` ⇒ at least one mismatch was detected.
 *   `missingFileCount` / `sizeMismatchCount` / `hashMismatchCount`
 *   are the bucketed counts; `examples` carries up to 10 sample
 *   paths PER bucket so the user gets actionable detail in the
 *   Done card without bloating the receipt JSON for huge mods.
 *   `retryAttempted` is true when we attempted a reinstall+reverify
 *   cycle. `retrySucceeded` is true when that recovery worked
 *   (even though the FINAL `kind` is "fail" — we keep `kind` as
 *   "fail" only when the LAST verify still failed; recovered mods
 *   surface as `kind === "ok"` with `retryAttempted: true`).
 */
export type ModVerificationReceipt =
  | ModVerificationOkReceipt
  | ModVerificationSkipReceipt
  | ModVerificationFailReceipt;

export type ModVerificationOkReceipt = {
  vortexModId: string;
  compareKey: string;
  /** Display name. UI-only, captured at verify time. */
  name: string;
  kind: "ok";
  /** verificationLevel that was actually run for this mod. */
  level: "fast" | "thorough";
  verifiedFileCount: number;
  /**
   * Of the files cross-referenced, how many got only the SIZE check although
   * `level` is `"thorough"` — because the curator's manifest records no
   * `sha256` for them (a build that could not read the file twice).
   *
   * Absent or 0 means the thorough run really was thorough throughout. It is
   * reported rather than folded into `verifiedFileCount` because a count that
   * includes size-only checks under a thorough label overstates the check
   * that ran, and this receipt is what a support session reads.
   *
   * Optional so a receipt written by an older build still parses.
   */
  sizeOnlyFileCount?: number;
  /** Files on disk not in the manifest snapshot (FOMOD divergence). */
  extraFileCount: number;
  /**
   * True when the initial verify failed but a one-shot reinstall
   * recovered the mod. Surfaced in the Done card as a soft
   * warning ("we re-installed mod X to fix lost files").
   */
  retryAttempted?: boolean;
  /**
   * Why this mod passed, when it did not pass by matching exactly.
   *
   * `kind: "ok"` covered three different facts: every file matched; the
   * curator's own staging had drifted from their archive; and the user has a
   * different installer variant. A support session reading the receipt could
   * not tell them apart, and the type's own docs claimed ok meant everything
   * matched. Absent means it really did.
   */
  okReason?: "curator-diverged" | "curator-only" | "variant-ambiguous";
};

export type ModVerificationSkipReceipt = {
  vortexModId: string;
  compareKey: string;
  name: string;
  kind: "skip";
  reason: ModVerificationSkipReason;
};

export type ModVerificationSkipReason =
  | "no-staging-files-in-manifest"
  | "verification-level-none"
  | "vortex-mod-missing-from-state"
  | "install-path-unresolvable"
  /**
   * The curator answered "ship my files" for this mod, so the package carries
   * its exact bytes and a later phase writes them.
   *
   * Not "ok" and not "fail": at the moment verification runs, the folder is
   * genuinely wrong AND is genuinely about to be corrected. Calling it "fail"
   * cost an uninstall, a re-download and a curator report for a mod nobody
   * needed to fix; calling it "ok" would claim a check that had not happened.
   * The mirror pass reports what it actually did.
   */
  | "pending-mirror"
  /**
   * The mod failed its first install and was RECOVERED by the retry pass,
   * which runs after the deploy — long after verification finished. There is
   * no verdict for it because the check had already run when it arrived.
   *
   * It exists so the receipt has one row per installed mod. Without it a
   * recovered mod simply had no entry, and "978 mods installed, 977 verified"
   * read as a verification that quietly lost one rather than a mod that was
   * never eligible.
   */
  | "recovered-after-verification"
  | "errored";

export type ModVerificationFailReceipt = {
  vortexModId: string;
  compareKey: string;
  name: string;
  kind: "fail";
  level: "fast" | "thorough";
  expectedFileCount: number;
  missingFileCount: number;
  sizeMismatchCount: number;
  hashMismatchCount: number;
  /** Up to ~30 representative paths across all buckets. */
  examples: ModVerificationFailExample[];
  /** True when a reinstall+reverify cycle was attempted. */
  retryAttempted: boolean;
  /**
   * ─── WHY IT FAILED, WHEN THE FILES ARE NOT THE REASON ─────────────────
   * Absent means the ordinary case: files are missing, truncated or corrupt,
   * and the counts below say which.
   *
   * `"stale-installer-options"` means the opposite — every file verified,
   * byte for byte, and the mod is still wrong because it was installed with
   * different FOMOD answers than the collection records. That row carries
   * `0 missing, 0 truncated, 0 corrupt`, and the Done screen rendered those
   * three zeroes under fixed prose reading "These mods extracted with missing
   * or corrupt files... The most common cause is antivirus quarantining
   * files; check your AV history". The user was sent to hunt corruption that
   * does not exist, and the one fact that would have helped appeared nowhere.
   *
   * `"own-installer-answers"`: the files DO differ, but the user chose to
   * review each installer and this mod has a FOMOD, so the difference is most
   * likely their own picks (4K instead of 2K reads as "truncated", an option
   * not taken as "missing"). The retry reopens the same dialog and lands the
   * same picks. hyniosys 11-01 was sent to their antivirus history for this.
   */
  failReason?: "stale-installer-options" | "own-installer-answers";
  /**
   * ─── DELETED: retrySucceeded ──────────────────────────────────────────
   * It was a REQUIRED field constructed at exactly one site with the literal
   * `false`, never set true anywhere, and read by nothing. Its own docblock
   * described semantics the runtime could not produce: a retry that succeeds
   * upgrades the record to `kind: "ok"`, so a fail receipt saying
   * `retrySucceeded: false` was not a claim about the retry at all — it was
   * the only value the field could ever hold.
   *
   * Support reading a receipt to answer "did the reinstall fix this mod?" got
   * `false` on every row, including for a mod whose retry DID succeed. A field
   * that always says the same thing is worse than an absent one, because it
   * looks like an answer.
   *
   * `retryAttempted` above is the real signal and stays.
   */
  /**
   * The repair uninstalled this mod and could not reinstall it, so it is no
   * longer on the machine.
   *
   * Its own field because it collapsed into `retryAttempted: true` alongside
   * two outcomes that mean the opposite — "reinstalled, still mismatching"
   * and "reinstalled under a new id, re-check errored" both leave a working
   * mod on disk. Only this one means the user lost it, and a receipt that
   * cannot tell those apart is not a report.
   */
  modRemoved?: boolean;
};

export type ModVerificationFailExample = {
  bucket: "missing" | "size" | "hash";
  path: string;
  /** For size: the manifest's expected size. For hash: expected sha256. */
  expected?: string;
  /** For size: the on-disk size. For hash: actual sha256. */
  actual?: string;
};

export type InstallTargetMode = "current-profile" | "fresh-profile";

/**
 * A single mod the driver installed (or marked as already-installed
 * and re-used) as part of this collection release.
 *
 * The shape is deliberately narrow — only what the resolver and the
 * eventual UI need. The full mod state lives on the Vortex side; the
 * receipt only carries the lineage tag.
 */
export type InstallReceiptMod = {
  /**
   * Vortex's internal mod id at install time. Stable per-machine;
   * the resolver uses this to find the matching `InstalledMod` in
   * Vortex state.
   */
  vortexModId: string;
  /**
   * The `compareKey` the manifest used at install time. The resolver
   * cross-checks this against the new manifest's compareKeys to
   * detect orphans.
   */
  compareKey: string;
  /** Mirrors `manifest.mods[i].source.kind`. UI-only. */
  source: "nexus" | "external";
  /** UI-only snapshot of the mod's display name at install time. */
  name: string;
  /** ISO-8601 UTC of when this specific mod was installed. */
  installedAt: string;
  /**
   * Fingerprint of this mod's staged files AS WE LEFT THEM.
   *
   * The reference for drift detection on a later update — and deliberately a
   * reference to OUR OWN work on THIS machine, never to the curator's disk.
   * A curator's staging can diverge from its archive in ways nobody notices
   * (post-install tooling, a file Vortex silently lost during their install),
   * so using it as the etalon would promote their accident to truth. This
   * hash makes only one claim, and it is one we can stand behind: this is
   * what the collection put here.
   *
   * A later mismatch therefore means "this changed since we installed it",
   * which is a fact — never "this is wrong", which would not be.
   *
   * Optional: absent on receipts written before it existed, and on a
   * "fast"-level install with no per-file sha256 to build one from. Absent
   * means UNKNOWN, and must never be read as "unchanged".
   */
  stagingSetHash?: string;

  /**
   * WHICH files `stagingSetHash` was taken over — a digest of the sorted path
   * list alone, with no content in it.
   *
   * The drift check compares the recorded hash against a fresh one derived
   * from the CURRENT manifest's list for the same mod, on the reasoning that
   * an unchanged `compareKey` implies an unchanged list. It does not:
   * `compareKey` encodes the ARCHIVE (`nexus:modId:fileId` or
   * `external:<sha256>`), so a curator who narrows or widens which of that
   * archive's files the collection records leaves it untouched while the set
   * changes underneath. Both sides then digest different lists, differ by
   * construction, and the player is told a folder nobody touched was edited.
   *
   * With this, that comparison can be made first: same paths and a different
   * content hash is drift; different paths means the question does not apply.
   *
   * Optional, and absent means UNKNOWN exactly as above — receipts written
   * before it existed have a `stagingSetHash` and no way to say what it
   * covered, so drift on them stays as trustworthy (and as approximate) as it
   * was.
   */
  stagingSetPaths?: string;

  /**
   * Set when this mod was installed from a hand-supplied archive that is NOT
   * the one the collection was built from, with both hashes.
   *
   * Only external mods can reach this: a Nexus mod is fetched by file id and
   * its bytes are checked against the manifest, while an external one is
   * chosen by a person and `installFromLocalArchive` deliberately allows a
   * different build — the author replaced the download, the page now offers a
   * newer version, the curator never heard about it.
   *
   * Recorded because the consequence outlives the install and the player will
   * not remember: this mod's files are that other version's, anything the
   * curator changed inside it may not fit, and every later question about the
   * mod — a failed verification, a mirror that could not finish, odd behaviour
   * in game — has this as its first candidate. Absent means "nothing was
   * wrong with the file", never "not checked": the check runs for every
   * hand-supplied archive that has a recorded sha256.
   */
  suppliedArchive?: { expected: string; actual: string };

  /**
   * Did Event Horizon PUT this mod here, or did it merely recognise one the
   * user already had?
   *
   * ─── WHY THIS EXISTS (NS-2) ───────────────────────────────────────────
   * The receipt describes "what this collection controls on this machine",
   * and until now it could not say who created any of it. `buildReceipt`
   * folds installed and carried mods into one array, and for an
   * `*-already-installed` decision the entry's `vortexModId` is the USER'S
   * mod id — so "Uninstall this collection" walked the whole list and
   * uninstalled every one. On a real run that is 1,755 mods of which 1,591
   * were adopted: the tool would have deleted 1,591 mods it never installed.
   *
   * The install journal knows this, but it is deleted on success, so the
   * fact has to live somewhere durable. Here.
   *
   * `"installed"` — this run (or an earlier run of this collection) created
   *   the mod. Safe to remove on uninstall.
   * `"adopted"` — the mod was already in the user's pool and we reused it.
   *   MUST NOT be removed.
   *
   * Optional: absent on receipts written before this field existed. Absent
   * means UNKNOWN, and an unknown must be treated as adopted — refusing to
   * delete something we cannot prove is ours is the only safe direction.
   */
  ownership?: "installed" | "adopted";

  /**
   * ─── THE MOD WE SWITCHED OFF TO MAKE ROOM FOR THIS ONE ────────────────
   * Set only by the alongside install. When a mirrored mod is one the user
   * already owns, Event Horizon installs the curator's copy BESIDE theirs and
   * then, in this collection's profile only, enables ours and disables theirs.
   *
   * That pairing was established and never recorded anywhere. Pass 5a2
   * overwrites `installedMods[i]` with our entry, so the user's mod id
   * survived only in a log line — and `handleUninstall` correctly removes our
   * copy (it is the one with `ownership: "installed"`) while nothing
   * re-enables theirs. The user is left with a mod that is installed, visible
   * in the list, and switched OFF in the profile they play, with the only
   * artefact that could explain it deleted along with the receipt.
   *
   * In fresh-profile mode the disable lands in a profile we created, so the
   * loss is cosmetic. Current-profile mode is a first-class install target and
   * runs the same code unchanged, which is what makes this reachable.
   *
   * Absent on every mod that displaced nothing, which is almost all of them.
   */
  displacedModId?: string;
};

/** What the install wrote into the user's INI files, and what it left. */
/**
 * A mod the install could not put on disk.
 *
 * Carries enough to RETRY it without re-resolving the whole collection: the
 * compareKey names the manifest entry, and the reason is what the user reads.
 */
export type InstallReceiptFailedMod = {
  compareKey: string;
  name: string;
  /** The error as it happened, verbatim. Never a category. */
  reason: string;
};

/** One light-flag rewrite, with the value it had before. */
export type PluginFlagChangeReceipt = {
  /** Plugin filename as it appears in the Data folder. */
  plugin: string;
  /** The flag BEFORE this install touched it — what an undo restores. */
  wasLight: boolean;
};

export type GameIniApplicationReceipt = {
  /** Settings whose value this install changed or added. */
  appliedCount: number;
  /** Settings already at the collection's value — nothing to do. */
  alreadyMatchedCount: number;
  /** Per-file, human-readable `key: before → after` lines. */
  changes: string[];
  /** Files the collection had settings for but that could not be written. */
  failed: Array<{ fileName: string; reason: string }>;
};
