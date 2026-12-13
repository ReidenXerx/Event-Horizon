/**
 * ──────────────────────────────────────────────────────────────────────
 * Collection Doctor — is this collection still what we installed?
 *
 * ─── WHAT "HEALTHY" MEANS, EXACTLY ─────────────────────────────────────
 * Identical to the LAST INSTALL OF THIS COLLECTION, as recorded in its
 * receipt. Not identical to the curator's disk, and not identical to the
 * manifest — the receipt is the only artefact that describes a state this
 * machine actually reached, so it is the only fair thing to be measured
 * against. Anything else reports drift the user never caused.
 *
 * That is the same reference discipline the drift detector already uses, and
 * it is deliberate: a curator's staging folder can be quietly corrupt, and
 * measuring users against it would turn the curator's bad day into everyone's.
 *
 * ─── WHY THE SPLIT ─────────────────────────────────────────────────────
 * {@link evaluateHealth} is pure: receipt + observations in, verdicts out. All
 * the Vortex reads live in the caller. That is what lets every interesting
 * case — a mod deleted, a plugin order rewritten by LOOT, a profile that no
 * longer exists — be tested without a running Vortex, which is the difference
 * between believing this works and knowing it.
 *
 * ─── EVERY FINDING MUST NAME ITS CURE ──────────────────────────────────
 * A diagnosis the user cannot act on is just anxiety. Each check that can fail
 * carries the install-pipeline step that repairs it, so the UI never has to
 * guess and the user never has to reinstall 900 mods to fix a plugin order.
 * ──────────────────────────────────────────────────────────────────────
 */

import { modsToSwitchOff } from "./extraMods";
import { assessNativeOnDisk, type NativeOnDisk } from "./nativeOnDisk";
import type { UserPluginMasters } from "../installer/repinPluginOrder";
/** Which aspect of the collection a check covers. */
import type { FomodReplayMode } from "../installer/fomodReplayMode";
import {
  type PluginOrderEntry,
} from "../installer/checkPluginOrder";
import {
  assessLoadOrder,
  canReapply,
  describeLoadOrder,
  skippedPluginOrder,
  type LoadOrderStatus,
  type OrderStanding,
} from "./loadOrderStatus";
import { judgeRecordedLightFlags } from "../manifest/pluginCapability";
import { findPlayerVariants, type PoolNexusMod } from "../installer/playerVariants";

export type HealthCheckId =
  /**
   * The run that wrote the receipt did not finish — mods it could not
   * install, or finishing steps the user stopped it before. Listed FIRST
   * because it changes what every other check means.
   */
  | "install-incomplete"
  | "profile"
  | "mods-present"
  | "mods-enabled"
  /** Mods switched on in the collection's profile that are not part of it (extraMods.ts, owner 2026-11-06). */
  | "extra-mods"
  /** A collection mod replaced by another file of the same Nexus page the player enabled (playerVariants.ts). */
  | "player-variants"
  | "staging"
  | "plugin-order"
  | "plugin-light-flags"
  | "mod-rules"
  /**
   * Two ids, because a LOOT userlist holds two different things and the
   * install writes them with two different counters.
   *
   * `userlist` is per-plugin ORDERING rules — after / req / inc.
   * `userlist-groups` is group ASSIGNMENTS — which group each plugin is in.
   *
   * They were one check, comparing rules-applied against plugin-entries-
   * present. On a real tester's collection that read "501 LOOT rules have
   * been added since installing" when the install had written all 501 itself
   * and nothing had drifted at all: `appliedRuleCount` was 0 because the
   * collection sets no ordering rules, `appliedGroupAssignmentCount` was 501,
   * and the current side counted entries, which is neither.
   */
  | "userlist"
  | "userlist-groups"
  /**
   * The script extender, its Address Library and the deployed plugin DLLs,
   * read from the game folder and judged for the game version installed NOW.
   * Lists what is still for another version after a player swapped mods.
   */
  | "native-plugins"
  /**
   * Which mod's copy of each contested file the game gets, against the
   * curator's own deployment (deploymentWinners.ts).
   */
  | "deploy-winners"
  /** Every file the curator recorded for a mirrored mod is at its path (mirrorLayout.ts). */
  | "mirror-layout";

/**
 * Deliberately five states, not "pass/fail".
 *
 * `unknown` is load-bearing and must never be rendered as a pass: a receipt
 * written before a feature existed cannot tell us anything about it, and
 * "we did not check" is not "it is fine".
 */
export type HealthStatus =
  | "healthy"
  | "drifted"
  | "broken"
  | "unknown"
  | "not-applicable";

/** The install-pipeline step that repairs a given finding. */
export type HealAction =
  | "reinstall-mods"
  | "enable-mods"
  | "reapply-rules"
  | "reapply-userlist"
  | "repin-plugin-order"
  | "restore-light-flags"
  | "switch-profile"
  /** Re-apply the collection's mod rules, then deploy, so each contested file goes to the mod the curator's did. */
  | "redeploy-winners"
  /** Let the player's own file of a collection mod's Nexus page stand for it (owner poll, 2026-10-06). */
  | "keep-player-versions"
  /** Switch off mods in the collection's profile that are not part of it; reversible, never removes (owner 2026-11-06). */
  | "disable-extra-mods";

export interface HealthCheck {
  id: HealthCheckId;
  /** Short label for the card. */
  title: string;
  status: HealthStatus;
  /** One line, written for a human who has not read any of this. */
  summary: string;
  /** Specifics — mod names, plugin names. Rendered as a list, may be long. */
  detail: string[];
  /** How many things are wrong, for a badge. 0 when healthy. */
  affectedCount: number;
  /** Absent when nothing can be done automatically. */
  heal?: { action: HealAction; label: string };
  /** The player kept this exact finding on purpose (keptOnPurpose.ts); shown as healthy until it changes. */
  keptOnPurpose?: boolean;
}

/** Everything the checks need, gathered from Vortex by the caller. */
export interface HealthObservations {
  /** Every mod of the game with its Nexus ids, for the player-variants check. Undefined: not read. */
  poolNexus?: PoolNexusMod[];
  /** The script-extender side of the game folder, for the installed game version (nativeOnDisk.ts). */
  nativeOnDisk?: NativeOnDisk;
  /**
   * Profile ids that currently exist for this game — `undefined` when
   * Vortex's profile table could not be read at all.
   *
   * ─── THESE THREE WERE THE ONLY NON-OPTIONAL FIELDS HERE ───────────────
   * `gather`'s header states that every field is `| undefined` and that
   * `undefined` means "could not read this", which the checks render as
   * `unknown` rather than as a pass or a failure. These three could not keep
   * that promise, because the type forbade it: their readers returned `[]`
   * for an unreadable state, and `[]` is not a gap here, it is a FINDING —
   * "the profile no longer exists", "978 of 978 mods are missing", with an
   * hour-long reinstall offered under it. A zero rendered as knowledge, which
   * is the one verdict this project refuses everywhere else.
   */
  existingProfileIds: readonly string[] | undefined;
  /** The profile Vortex is on right now, if any. */
  activeProfileId: string | undefined;
  /** Vortex mod ids currently installed for this game, or `undefined`. */
  installedModIds: readonly string[] | undefined;
  /** Vortex mod ids enabled in the receipt's profile, or `undefined`. */
  enabledModIds: readonly string[] | undefined;
  /** Set when the receipt's profile is a curator's build profile: the collection it builds. */
  buildSourceOf?: string;
  /** Mod ids of every collection installed into the receipt's profile: never "not in the collection". */
  otherCollectionModIds?: readonly string[];
  /**
   * Mods whose staging folder no longer matches what we installed, by
   * compareKey. Empty when nothing drifted; `undefined` when not checked
   * (the deep scan is opt-in because it hashes real bytes).
   */
  driftedCompareKeys: readonly string[] | undefined;
  /**
   * Current plugins.txt order, or undefined when the game has none.
   *
   * Carries `enabled`, and must: a disabled plugin occupies a line in the
   * file and changes nothing about what loads, so a comparison that cannot
   * see the flag has to treat every one of them as a positional difference.
   */
  currentPluginOrder: readonly PluginOrderEntry[] | undefined;
  /**
   * The order Vortex HOLDS right now (its loadOrder state), natives excluded.
   * What the watcher compares and what plugins.txt is about to become; the
   * file lags it by a moment. Absent when the plugin extension lists nothing.
   */
  currentPluginOrderFromState?: readonly PluginOrderEntry[];
  /** plugins.txt on disk disagrees with Vortex's state right now (a write in flight, or a hand edit). */
  pluginsTxtMismatch?: boolean;
  /**
   * The game's own plugins, lowercased. Vortex never writes them to
   * `loadOrder`, so the state order has none; the curator's baseline may.
   * Excluded from both sides — the card always did, and a check that did not
   * reported every native as a missing plugin.
   */
  nativePluginNames?: readonly string[];
  /**
   * Masters of the user's own plugins (lowercased name → masters), for the
   * re-apply preview: the heal keeps a user's patch below the collection
   * plugin it patches, and the preview must show the same moves.
   */
  userPluginMasters?: UserPluginMasters;
  /**
   * Whether this receipt's order is the one Vortex has active: its game, its
   * profile, and not superseded by a newer install into that profile.
   * Absent, the order check falls back to comparing profiles alone.
   */
  loadOrderStanding?: OrderStanding;
  /**
   * ESL / light flag of each recorded plugin as it is on disk NOW, keyed by
   * LOWERCASED name. `undefined` when it could not be read at all — which is
   * "not checked", never "no drift".
   */
  currentPluginLightFlags?: Readonly<Record<string, boolean>>;
  /** Mod rules currently set for this game, counted. */
  currentModRuleCount: number | undefined;
  /**
   * Per-plugin ORDERING rules currently set — entries carrying after / req /
   * inc. NOT the number of plugin entries: an entry that only names a group
   * carries no rule, and counting it here is what made this check report
   * permanent drift.
   */
  currentUserlistRuleCount: number | undefined;
  /** Plugin entries currently assigned to a LOOT group, counted. */
  currentUserlistGroupAssignmentCount: number | undefined;
  /**
   * The player's deployment against the curator's, for contested files.
   * Absent when the package recorded no winners (built before this existed)
   * or the player's deployment could not be read — "not checked", never
   * "fine".
   */
  deployWinners?: import("../installer/deploymentCheck").DeployCheckResult;
  /**
   * Mirrored mods whose folder lacks files the curator recorded. Absent when
   * the package was not found — "not checked", never "fine".
   */
  mirrorLayout?: import("./mirrorLayout").MirrorLayoutResult;
}

/**
 * The recorded ESL flags Doctor may judge in this game, and why not when not.
 *
 * A receipt's `light` values mean "light" only if they were read from the
 * game's own light bit. One from before flags were per game was read at 0x200,
 * which is not Starfield's light bit — judged against a correct read of the
 * disk it reports drift on unrelated bits, and restoring it writes them. Such
 * values are removed, and the reason is carried instead, for both the health
 * check and the read of the disk.
 */
export function doctorLightFlagBaseline<T extends { name: string; enabled: boolean; light?: boolean }>(
  gameId: string,
  baseline: readonly T[] | undefined,
  recordedLightFlagBit: number | undefined,
): { baseline: T[] | undefined; refused?: string } {
  if (baseline === undefined) return { baseline: undefined };
  if (!baseline.some((e) => e.light !== undefined)) return { baseline: [...baseline] };
  const verdict = judgeRecordedLightFlags(gameId, recordedLightFlagBit);
  if (verdict.usable) return { baseline: [...baseline] };
  return {
    baseline: baseline.map((e) => {
      const { light, ...rest } = e;
      void light;
      return rest as T;
    }),
    refused: verdict.reason,
  };
}

/**
 * Contested files where the player's game got a different mod's copy than
 * the curator's did, or nothing at all.
 *
 * The case it exists for: an Ivy updated through several revisions gave
 * every new character "nailed" breasts, a fresh install did not, and every
 * file of every mod verified (alasdairn, 2026-10-04). Which copy of a body or
 * skeleton mesh WINS is decided at deploy time, by rules and by whatever else
 * is enabled, and nothing compared it with the curator's.
 */
export function deployWinnersCheck(obs: HealthObservations["deployWinners"]): HealthCheck {
  const base = { id: "deploy-winners" as const, title: "Which mod each file comes from" };
  if (obs === undefined || obs.kind === "not-checked") {
    return {
      ...base,
      status: "unknown",
      summary:
        obs === undefined
          ? "Not checked: the collection's package was not found, and the check compares against it."
          : `Not checked: ${obs.why}`,
      detail: [],
      affectedCount: 0,
    };
  }
  const n = obs.findings.length;
  if (n === 0) {
    return {
      ...base,
      status: "healthy",
      summary:
        `Every one of the ${obs.judgedPaths} files the collection ships comes from the collection's own mods` +
        (obs.judgedWinners > 0
          ? `, and each of the ${obs.judgedWinners} files several of them share comes from the same mod as on the creator's game.`
          : ".") +
        " Files inside .ba2 archives are not covered.",
      detail: [],
      affectedCount: 0,
    };
  }
  return {
    ...base,
    status: "drifted",
    summary:
      `${n} file${n === 1 ? "" : "s"} the collection ships ${n === 1 ? "comes" : "come"} from a different mod than on ` +
      `the creator's game, or ${n === 1 ? "is" : "are"} not deployed. Every mod's own files can be intact while the ` +
      `game uses another copy.` +
      (obs.fixable || obs.pinnable === true
        ? ""
        : " The collection's rules do not decide these, so re-applying them would change nothing: switch the named mod off, or order it yourself."),
    detail: obs.lines,
    affectedCount: n,
    ...(obs.pinnable === true
      ? { heal: { action: "redeploy-winners" as const, label: "Make them come from the creator's mods and deploy" } }
      : obs.fixable
        ? { heal: { action: "redeploy-winners" as const, label: "Re-apply the collection's rules and deploy" } }
        : {}),
  };
}

export function mirrorLayoutCheck(obs: HealthObservations["mirrorLayout"]): HealthCheck {
  const base = { id: "mirror-layout" as const, title: "Curator's file layout" };
  if (obs === undefined || obs.kind === "not-checked") {
    return {
      ...base,
      status: "unknown",
      summary:
        obs === undefined
          ? "Not checked: the collection's package was not found, and the check compares against it."
          : `Not checked: ${obs.why}`,
      detail: [],
      affectedCount: 0,
    };
  }
  if (obs.judged === 0 && obs.findings.length === 0) {
    return {
      ...base,
      status: "not-applicable",
      summary: "No mod in this collection is rearranged into the curator's layout.",
      detail: [],
      affectedCount: 0,
    };
  }
  const n = obs.findings.length;
  if (n === 0) {
    return {
      ...base,
      status: "healthy",
      summary: `All ${obs.judged} mod${obs.judged === 1 ? "" : "s"} the curator rearranged ${obs.judged === 1 ? "has" : "have"} every file where the curator put it.`,
      detail: [],
      affectedCount: 0,
    };
  }
  return {
    ...base,
    status: "drifted",
    summary:
      `${n} mod${n === 1 ? " is" : "s are"} still laid out as ${n === 1 ? "its" : "their"} archive ships, not as the ` +
      `curator arranged ${n === 1 ? "it" : "them"}. The game may load the wrong files, or plugins the collection does not use.`,
    detail: obs.findings.map(
      (f) => `${f.name}: ${f.missing} of ${f.of} files are not where the curator put them (e.g. ${f.examples[0] ?? "?"})`,
    ),
    affectedCount: n,
    heal: { action: "reinstall-mods" as const, label: `Re-apply the curator's layout (${n} mod${n === 1 ? "" : "s"})` },
  };
}

/** The minimum of a receipt these checks read. */
export interface HealthReceiptView {
  packageName: string;
  packageVersion: string;
  /** The game the collection was installed for; the order check names it. */
  gameId?: string;
  vortexProfileId: string;
  /** Display name of that profile, for "installed in profile X". */
  vortexProfileName?: string;
  mods: ReadonlyArray<{ vortexModId: string; compareKey: string; name: string }>;
  /** Mods installed by an earlier revision and dropped by the curator since. */
  retiredMods?: ReadonlyArray<{ vortexModId: string; retiredInVersion?: string }>;
  /** The player's own mods carried from the previous revision; never "extra". */
  playerModsCarried?: readonly string[];
  rulesApplication?: {
    appliedRuleCount?: number;
    baselinePluginOrder?: readonly (PluginOrderEntry & {
      /** The curator's ESL flag, when the package recorded one. */
      light?: boolean;
    })[];
    /**
     * Why the recorded flags cannot be judged in this game, when they cannot
     * (see {@link doctorLightFlagBaseline}). Shown in place of a verdict, with
     * nothing offered to restore.
     */
    lightFlagsRefused?: string;
  };
  userlistApplication?: {
    appliedRuleCount?: number;
    /**
     * Already written by every install — it just had no reader. A receipt
     * from before this check still parses; the group check reports
     * `unknown` for one that genuinely lacks the number, which is the
     * honest answer rather than a zero.
     */
    appliedGroupAssignmentCount?: number;
  };
  /**
   * How the curator's installer answers were replayed.
   *
   * `"supervised"` means the user could have changed them, which makes drift
   * ambiguous rather than wrong — see the staging check.
   */
  fomodReplayMode?: FomodReplayMode;
  /**
   * ─── WHAT THE RUN THAT WROTE THIS COULD NOT DO ────────────────────────
   * A receipt used to assert one thing: the collection IS installed. It now
   * also gets written by a run that installed 978 of 979 mods, or one the
   * user stopped after the deploy — because 978 mods with provenance beat 978
   * mods with none (NS-2).
   *
   * Both fields were written and read by NOTHING. The Doctor computed
   * `mods-present` from `receipt.mods`, which only ever held the mods that
   * DID install, so it reported "All 978 mods are still installed" about a
   * collection missing one — and the plugin-order check reported drift on an
   * order the run had deliberately not applied.
   *
   * Absent means the run completed; presence IS the signal.
   */
  failedMods?: ReadonlyArray<{ name: string; reason: string }>;
  finishingSkipped?: readonly string[];
}

/**
 * ─── ONE ASSESSMENT OF THE LOAD ORDER ─────────────────────────────────
 * The plugin-order check below and the Doctor's Load order card both call
 * this. They used to compute their own answers: the card dropped natives and
 * the check did not, the check decided "not applicable" from plugins.txt while
 * comparing Vortex's state, and neither asked whether the order on screen was
 * this receipt's at all. Two answers on one page, one of them with a button.
 *
 * The order compared is Vortex's state (settled: Doctor and the live watcher
 * must agree instantly), with plugins.txt only when the state lists nothing.
 */
export function assessObservedLoadOrder(
  receipt: HealthReceiptView,
  obs: HealthObservations,
): LoadOrderStatus {
  const baseline = receipt.rulesApplication?.baselinePluginOrder;
  if (baseline === undefined || baseline.length === 0) return { kind: "no-baseline" };
  if (skippedPluginOrder(receipt.finishingSkipped)) return { kind: "not-applied" };
  /**
   * Without a gathered standing, the profile comparison alone still holds:
   * the order Vortex reports is the ACTIVE profile's, so a receipt for any
   * other profile is not judged — including when the active one is unknown.
   */
  const standing: OrderStanding =
    obs.loadOrderStanding ??
    (obs.activeProfileId === receipt.vortexProfileId
      ? { kind: "owner" }
      : { kind: "other-profile", profileName: receipt.vortexProfileName ?? receipt.vortexProfileId });
  return assessLoadOrder({
    baseline: baseline.map((e) => ({ name: e.name, enabled: e.enabled })),
    current: obs.currentPluginOrderFromState ?? obs.currentPluginOrder,
    natives: new Set((obs.nativePluginNames ?? []).map((n) => n.trim().toLowerCase())),
    standing,
    ...(receipt.gameId !== undefined ? { gameId: receipt.gameId } : {}),
    ...(obs.userPluginMasters !== undefined ? { playerRules: obs.userPluginMasters } : {}),
  });
}

const MAX_DETAIL = 25;

/** Cap a list for display without pretending it is complete. */
function detailList(names: readonly string[]): string[] {
  if (names.length <= MAX_DETAIL) return [...names];
  return [
    ...names.slice(0, MAX_DETAIL),
    `…and ${names.length - MAX_DETAIL} more`,
  ];
}


/**
 * Diagnose. Pure — every Vortex read happens in the caller.
 */
export function evaluateHealth(
  receipt: HealthReceiptView,
  obs: HealthObservations,
): HealthCheck[] {
  const checks: HealthCheck[] = [];

  // ── profile ──────────────────────────────────────────────────────────
  const profilesUnreadable = obs.existingProfileIds === undefined;
  const profileGone =
    obs.existingProfileIds !== undefined &&
    !obs.existingProfileIds.includes(receipt.vortexProfileId);
  /**
   * ─── A DIFFERENT GAME IS NOT A DIFFERENT PROFILE ──────────────────────
   * `obs.activeProfileId` is the ACTIVE GAME's active profile, and this check
   * compared it against the receipt's with no game term at all. With Vortex on
   * Fallout 4 and a Skyrim receipt on screen — which `pickDoctorReceipt`
   * reaches by its newest-install fallback, and the collection picker reaches
   * directly — the card read "you are on a different profile" and offered
   * "Switch to that profile" in one press.
   *
   * That cure dispatches a profile switch, which purges every deployed file
   * from the game folder, while `describeHeal` tells the player "Nothing is
   * installed or removed". `assessObservedLoadOrder` already models this
   * exactly, returning `not-active-game` and suppressing its own heal; the
   * same standing is on the observations and was not read here.
   */
  const wrongGame = obs.loadOrderStanding?.kind === "not-active-game";
  checks.push({
    id: "profile",
    title: "Profile",
    status: profilesUnreadable
      ? "unknown"
      : profileGone
        ? "broken"
        : wrongGame
          ? "not-applicable"
          : obs.activeProfileId === receipt.vortexProfileId
            ? "healthy"
            : "drifted",
    summary: profilesUnreadable
      ? "Vortex's profile list could not be read, so this was not checked."
      : profileGone
        ? "The profile this collection was installed into no longer exists."
        : wrongGame
          ? `This collection is for another game, and Vortex is not managing ` +
            `it right now — so its profile is not one you can be on. Switch ` +
            `games in Vortex to check it.`
          : obs.activeProfileId === receipt.vortexProfileId
            ? "You are on the profile this collection was installed into."
            : "The collection is installed, but you are on a different profile.",
    detail: profileGone ? [`Missing profile: ${receipt.vortexProfileId}`] : [],
    affectedCount: profileGone ? 1 : 0,
    /**
     * A profile that is gone cannot be recreated from a receipt — the mods
     * would have to be reinstalled — so only the survivable case offers a fix.
     *
     * And never across games: the cure purges every deployed file from the
     * game folder while its own description says "Nothing is installed or
     * removed", so offering it for a collection Vortex is not currently
     * managing is the wrong button under the wrong sentence.
     */
    ...(!profileGone &&
    !wrongGame &&
    obs.activeProfileId !== receipt.vortexProfileId
      ? {
          heal: {
            action: "switch-profile" as const,
            label: "Switch to that profile",
          },
        }
      : {}),
  });

  /**
   * ─── THE RUN THAT WROTE THIS RECEIPT DID NOT FINISH ───────────────────
   * Before every other check, because it changes what the others MEAN. A
   * missing plugin order is not drift when the run never applied one, and a
   * mod that is absent because it failed to install is not a mod that
   * vanished afterwards.
   */
  const failedMods = receipt.failedMods ?? [];
  const finishingSkipped = receipt.finishingSkipped ?? [];
  if (failedMods.length > 0 || finishingSkipped.length > 0) {
    const parts: string[] = [];
    if (failedMods.length > 0) {
      parts.push(
        `${failedMods.length} mod(s) could not be installed, so this ` +
          `collection is incomplete`,
      );
    }
    if (finishingSkipped.length > 0) {
      parts.push(
        `you stopped the install before it finished ` +
          `${finishingSkipped.join(", ")}`,
      );
    }
    checks.push({
      id: "install-incomplete",
      title: "Install did not finish",
      status: "broken",
      summary: `${parts.join("; ")}. Run the install again to finish it.`,
      detail: detailList([
        ...failedMods.map((m) => `${m.name} — ${m.reason}`),
        ...finishingSkipped.map((phase) => `not applied: ${phase}`),
      ]),
      affectedCount: failedMods.length + finishingSkipped.length,
    });
  }

  // ── mods present ─────────────────────────────────────────────────────
  // An unreadable mod table would make every mod "missing"; see the field.
  const modsUnreadable = obs.installedModIds === undefined;
  const installed = new Set(obs.installedModIds ?? []);
  /**
   * Collection mods the player replaced with another file of the same mod.
   * Only the "Your own versions" card speaks for these. Listing them here too
   * offered "Enable" (and "Repair all") on the collection's file beside
   * "Keep yours" on the player's, and pressing it left BOTH enabled
   * (alasdairn, Ivy Rev 13: 1k and 4k LODs at once).
   */
  const variants =
    !modsUnreadable && obs.enabledModIds !== undefined && obs.poolNexus !== undefined
      ? findPlayerVariants({ receiptMods: receipt.mods, pool: obs.poolNexus, enabled: new Set(obs.enabledModIds) })
      : [];
  const replacedByPlayer = new Set(variants.map((v) => v.compareKey));
  const missing = modsUnreadable
    ? []
    : receipt.mods.filter((m) => !installed.has(m.vortexModId) && !replacedByPlayer.has(m.compareKey));
  checks.push({
    id: "mods-present",
    title: "Mods installed",
    status: modsUnreadable
      ? "unknown"
      : missing.length === 0
        ? "healthy"
        : "broken",
    summary: modsUnreadable
      ? "Vortex's mod list could not be read, so this was not checked."
      : missing.length === 0
        ? // Says "the ones it installed", not "all of them", when the run is
          // known to have left some out. The old wording read as a clean bill
          // of health for a collection that is short a mod.
          failedMods.length > 0
          ? `All ${receipt.mods.length} mods this install placed are still ` +
            `installed — but ${failedMods.length} more never installed at all.`
          : `All ${receipt.mods.length} mods are still installed.`
        : `${missing.length} of ${receipt.mods.length} mods are missing.`,
    detail: detailList(missing.map((m) => m.name)),
    affectedCount: missing.length,
    ...(missing.length > 0
      ? {
          heal: {
            action: "reinstall-mods" as const,
            label: `Reinstall ${missing.length} missing mod${missing.length === 1 ? "" : "s"}`,
          },
        }
      : {}),
  });

  // ── the player's own versions ──────────────────────────────────────────
  // Shown only when there is something to say: a collection mod missing or
  // off while another file of the same Nexus page is enabled. Offered, never
  // assumed: only the player knows a same-page file is a variant (owner poll,
  // 2026-10-06). The mods-present card still offers the reinstall instead.
  {
    if (variants.length > 0) {
      const n = variants.length;
      checks.push({
        id: "player-variants",
        title: "Your own versions",
        status: "drifted",
        summary:
          `${n} collection mod${n === 1 ? " is" : "s are"} replaced by another file of the same mod that you ` +
          `enabled (for example 4k textures instead of 2k). Keep yours, and Event Horizon stops reporting ` +
          `${n === 1 ? "it" : "them"} and keeps your file on updates.`,
        detail: detailList(variants.map((v) => `${v.name}: you use "${v.variant.name}"`)),
        affectedCount: n,
        heal: { action: "keep-player-versions", label: `Keep your version${n === 1 ? "" : "s"}` },
      });
    }
  }

  // ── mods enabled ─────────────────────────────────────────────────────
  // Only meaningful for mods that are actually present; a missing mod being
  // disabled is the same finding twice.
  const enabledUnreadable = obs.enabledModIds === undefined || modsUnreadable;
  const enabled = new Set(obs.enabledModIds ?? []);
  const disabled = enabledUnreadable
    ? []
    : receipt.mods.filter(
        (m) => installed.has(m.vortexModId) && !enabled.has(m.vortexModId) && !replacedByPlayer.has(m.compareKey),
      );
  checks.push({
    id: "mods-enabled",
    title: "Mods enabled",
    status: enabledUnreadable
      ? "unknown"
      : disabled.length === 0
        ? "healthy"
        : "drifted",
    summary: enabledUnreadable
      ? "The profile's mod state could not be read, so this was not checked."
      : disabled.length === 0
        ? "Every installed mod is enabled in the profile."
        : `${disabled.length} installed mod${disabled.length === 1 ? " is" : "s are"} disabled. ` +
          `Switching a mod off is usually deliberate — enabling them again ` +
          `restores the collection's set.`,
    detail: detailList(disabled.map((m) => m.name)),
    affectedCount: disabled.length,
    ...(disabled.length > 0
      ? {
          heal: {
            action: "enable-mods" as const,
            label: `Enable ${disabled.length} mod${disabled.length === 1 ? "" : "s"}`,
          },
        }
      : {}),
  });

  // ── mods that are not the collection's ───────────────────────────────
  // Only when the pool was read: without names there is nothing to list.
  if (obs.buildSourceOf !== undefined) {
    // Mods queued for the next revision live here; switching them off would undo a curator's week.
    checks.push({
      id: "extra-mods",
      title: "Mods not in the collection",
      status: "not-applicable",
      summary: `This is the profile ${obs.buildSourceOf} is built from, so mods not yet in the collection are expected here.`,
      detail: [],
      affectedCount: 0,
    });
  } else if (!enabledUnreadable && obs.poolNexus !== undefined) {
    const extra = modsToSwitchOff({
      receipt,
      otherCollectionModIds: obs.otherCollectionModIds ?? [],
      pool: obs.poolNexus,
      enabled,
    });
    const n = extra.length;
    const carriedOn = (receipt.playerModsCarried ?? []).filter((id) => enabled.has(id)).length;
    const onlyOurs =
      carriedOn > 0
        ? `Only the collection's mods and the ${carriedOn} of your own you carried over from the previous revision are switched on.`
        : "Only the collection's mods are switched on.";
    checks.push({
      id: "extra-mods",
      title: "Mods not in the collection",
      status: n === 0 ? "healthy" : "drifted",
      summary:
        n === 0
          ? onlyOurs
          : `${n} mod${n === 1 ? " that is" : "s that are"} not part of the collection ${n === 1 ? "is" : "are"} switched on. ` +
            `Switching ${n === 1 ? "it" : "them"} off is reversible: nothing is removed, and you can switch your own back on in Vortex's Mods tab.`,
      detail: detailList(extra.map((m) => m.name)),
      affectedCount: n,
      ...(n > 0
        ? { heal: { action: "disable-extra-mods" as const, label: `Switch off ${n} mod${n === 1 ? "" : "s"}` } }
        : {}),
    });
  }

  // ── staging bytes ────────────────────────────────────────────────────
  if (obs.driftedCompareKeys === undefined) {
    checks.push({
      id: "staging",
      title: "Mod files",
      status: "unknown",
      summary: "Not checked — this one reads every file, so it runs on request.",
      detail: [],
      affectedCount: 0,
    });
  } else {
    const drifted = new Set(obs.driftedCompareKeys);
    const names = receipt.mods
      .filter((m) => drifted.has(m.compareKey))
      .map((m) => m.name);
    checks.push({
      id: "staging",
      title: "Mod files",
      status: names.length === 0 ? "healthy" : "drifted",
      summary:
        names.length === 0
          ? "Every mod's files are exactly as installed."
          : `${names.length} mod${names.length === 1 ? " has" : "s have"} changed on disk since installing.`,
      detail:
        names.length > 0 && receipt.fomodReplayMode === "supervised"
          ? [
              // The receipt records the RESULT, not the answers behind it, so
              // a deliberate deviation and a corrupted staging folder are
              // indistinguishable here. Reinstalling replays the CURATOR's
              // answers, which would undo the former. Say it before they
              // click, not after.
              "Note: you chose to review each installer on this install, so " +
                "some of these differences may be answers you changed on " +
                "purpose. Reinstalling restores the curator's answers.",
              ...detailList(names),
            ]
          : detailList(names),
      affectedCount: names.length,
      ...(names.length > 0
        ? {
            heal: {
              action: "reinstall-mods" as const,
              label: `Reinstall ${names.length} changed mod${names.length === 1 ? "" : "s"}`,
            },
          }
        : {}),
    });
  }

  // ── plugin order ─────────────────────────────────────────────────────
  const baseline = receipt.rulesApplication?.baselinePluginOrder;
  /**
   * ─── A PHASE THAT NEVER RAN IS NOT DRIFT ──────────────────────────────
   * `baselinePluginOrder` is recorded unconditionally, OUTSIDE the
   * `stopBeforeWriting` gate, so a run the user stopped after the deploy
   * recorded an order it then deliberately did not apply. Comparing against
   * it reported the user'''s plugins as "drifted" from a state that never
   * existed on their machine — and offered to heal it, which would apply the
   * order they had just stopped.
   *
   * "Not applied" and "applied then changed" are different facts with
   * different remedies, and only one of them is the user'''s doing.
   */
  const orderNotApplied = skippedPluginOrder(finishingSkipped);
  const assessedOrder = assessObservedLoadOrder(receipt, obs);
  if (orderNotApplied) {
    checks.push({
      id: "plugin-order",
      title: "Plugin order",
      status: "unknown",
      summary:
        "You stopped this install before it applied the load order, so " +
        "there is nothing to compare against yet. Run the install again to " +
        "finish it.",
      detail: [],
      affectedCount: 0,
    });
  } else if (baseline === undefined || baseline.length === 0) {
    checks.push({
      id: "plugin-order",
      title: "Plugin order",
      status: "unknown",
      summary:
        "This install did not record a plugin order, so there is nothing to compare against.",
      detail: [],
      affectedCount: 0,
    });
  } else if (assessedOrder.kind === "plugins-off") {
    /**
     * ─── OFF, NOT OUT OF ORDER ──────────────────────────────────────────
     * Settled with the user: its own status. The order holds; plugins the
     * curator enabled are off or not installed. No heal — the re-apply keeps
     * every enabled flag, so it would report success and change nothing —
     * and no wording that blames a sort that did not happen.
     */
    const said = describeLoadOrder(assessedOrder);
    checks.push({
      id: "plugin-order",
      title: "Plugin order",
      status: "drifted",
      summary: said.headline,
      detail: said.detail,
      affectedCount: assessedOrder.missing.length,
    });
  } else if (!canReapply(assessedOrder)) {
    /**
     * ─── NOT THIS RECEIPT'S ORDER TO JUDGE ──────────────────────────────
     * Another game, another profile, or a newer install into this profile —
     * or no plugin list at all. No verdict and, above all, no heal: the
     * re-apply writes into whatever order Vortex has active.
     */
    const said = describeLoadOrder(assessedOrder);
    checks.push({
      id: "plugin-order",
      title: "Plugin order",
      status:
        assessedOrder.kind === "no-baseline" || assessedOrder.kind === "not-applied"
          ? "unknown"
          : "not-applicable",
      summary:
        assessedOrder.kind === "not-applicable"
          ? "This game does not use a plugins.txt."
          : said.headline,
      detail: said.detail,
      affectedCount: 0,
    });
  } else {
    /**
     * ─── ONE DEFINITION OF "THE ORDER MATCHES" ──────────────────────────
     * This used to be a local `orderMatches` that bailed on
     * `a.length !== b.length` and then compared index by index. Fed the
     * curator's FULL baseline against the user's FULL plugins.txt, on a real
     * profile those lengths always differ — the user has their own plugins —
     * so it reported "drifted" on installs that reproduced perfectly, with a
     * summary quoting two plugin counts as though that were the finding.
     *
     * `comparePluginOrder` is the same question answered properly, and its
     * three choices are each argued where it lives: compare only ENABLED
     * plugins, compare only the SHARED subset, and compare RELATIVE sequence
     * rather than absolute index. The user's own extra plugins are not a
     * fault; a disabled plugin's position is not a fault.
     *
     * A diagnostic that is red on healthy machines teaches people to ignore
     * it, which is the expensive direction for a tool nobody can inspect.
     */
    // Settled with the user: Vortex's state is the source, so Doctor and the
    // live watcher agree instantly; the file is reported when it disagrees.
    // Read off the one assessment (see assessObservedLoadOrder), never
    // recomputed here.
    const drift =
      assessedOrder.kind === "drifted"
        ? assessedOrder.drift
        : { missing: [], extra: [], misordered: [], compared: assessedOrder.owned };
    const same = assessedOrder.kind === "matches";
    checks.push({
      id: "plugin-order",
      title: "Plugin order",
      status: same ? "healthy" : "drifted",
      summary: same
        ? `All ${drift.compared} shared plugins load in the order the ` +
          `curator had.`
        : drift.misordered.length > 0
          ? `${drift.misordered.length} of ${drift.compared} shared plugins ` +
            `load in a different order than the curator had.`
          : `${drift.missing.length} plugin(s) the curator enabled are not ` +
            `enabled here.`,
      detail: same
        ? []
        : [
            ...drift.misordered
              .slice(0, 4)
              .map((m) => `"${m.name}" should load after "${m.expectedAfter}"`),
            ...(drift.missing.length > 0
              ? [`Not present or not enabled: ${drift.missing.slice(0, 4).join(", ")}`]
              : []),
            ...(obs.pluginsTxtMismatch === true
              ? ["plugins.txt on disk does not yet match what Vortex holds; it is written a moment after a change."]
              : []),
          ],
      affectedCount: same ? 0 : drift.misordered.length + drift.missing.length,
      /**
       * ─── OFFERED EVEN WHEN THE CHECK IS HEALTHY ──────────────────────
       * The only heal on this panel that is useful on a HEALTHY machine, and
       * it is the one users ask for by name.
       *
       * Vortex sorts plugins with LOOT automatically — `autoSort` is on by
       * default — so the curator's order is liable to be replaced long after
       * the install, by an ordinary deploy or by enabling one plugin. The
       * install now offers to turn that off, but a user who leaves it on, or
       * who sorts by hand, needs a way back that does not mean re-running an
       * hour-long install.
       *
       * Safe to press at any time: the heal re-pins the recorded order with
       * `skipSort`, which is idempotent — pressing it on a machine that is
       * already correct changes nothing.
       */
      heal: {
        action: "repin-plugin-order" as const,
        label: same
          ? "Re-apply the curator's plugin order"
          : "Restore the curator's plugin order",
      },
    });
  }

  // ── ESL / light flags ────────────────────────────────────────────────
  /**
   * ─── THE FLAG LIVES IN THE FILE, SO IT CAN BE UNDONE ────────────────
   * Under copy deployment a Vortex purge rewrites plugins from staging and
   * silently reverts the install's flag repair. Nothing re-checked it: on the
   * profile this was built for, 1421 of 1607 plugins are light, and losing
   * them puts the setup roughly 1200 plugins over the 254 limit — the game
   * simply stops starting, with Doctor reporting everything healthy.
   */
  const recordedFlags = (baseline ?? []).filter((p) => p.light !== undefined);
  const onDisk = obs.currentPluginLightFlags;
  const lightFlagsRefused = receipt.rulesApplication?.lightFlagsRefused;
  if (lightFlagsRefused !== undefined) {
    // Checked before the values are looked at: they are not evidence of
    // anything in this game, so neither "healthy" nor "drifted" is honest.
    checks.push({
      id: "plugin-light-flags",
      title: "ESL (light) flags",
      status: "unknown",
      summary: `The ESL flags this install recorded were not checked. ${lightFlagsRefused}`,
      detail: [],
      affectedCount: 0,
    });
  } else if (recordedFlags.length === 0) {
    /**
     * Two different situations, and one sentence covered both badly. "This
     * install did not record any ESL flags" reads as something having gone
     * wrong NOW, and was reported as a bug in exactly those words. Almost
     * always it means the collection was installed by an Event Horizon that
     * did not yet carry the curator's flags — a fact about that install's
     * age, with nothing to fix and a clear way forward.
     */
    const recordedAnOrder = (baseline ?? []).length > 0;
    checks.push({
      id: "plugin-light-flags",
      title: "ESL (light) flags",
      status: "unknown",
      summary: recordedAnOrder
        ? "This collection was installed before Event Horizon recorded the " +
          "curator's ESL flags, so there is nothing to compare against. " +
          "Installing it again with this version records them."
        : "This install recorded no plugin list, so there are no ESL flags " +
          "to compare against.",
      detail: [],
      affectedCount: 0,
    });
  } else if (onDisk === undefined) {
    checks.push({
      id: "plugin-light-flags",
      title: "ESL (light) flags",
      status: "unknown",
      summary:
        "The plugin files could not be read, so their ESL flags were not " +
        "checked. That is not the same as them being correct.",
      detail: [],
      affectedCount: 0,
    });
  } else {
    const wrong = recordedFlags.filter((p) => {
      const now = onDisk[p.name.toLowerCase()];
      // Absent means we could not read that one. Not evidence of drift.
      return now !== undefined && now !== p.light;
    });
    // Only a flag that was CLEARED costs a load-order slot; one wrongly set
    // is a different problem and much rarer. Both are drift, but the count
    // that decides whether the game starts is this one.
    const lostLight = wrong.filter((p) => p.light === true).length;
    checks.push({
      id: "plugin-light-flags",
      title: "ESL (light) flags",
      status: wrong.length === 0 ? "healthy" : "drifted",
      summary:
        wrong.length === 0
          ? `All ${recordedFlags.length} recorded ESL flags still match the ` +
            `curator's.`
          : `${wrong.length} plugin(s) no longer carry the ESL flag the ` +
            `curator had` +
            (lostLight > 0
              ? ` — ${lostLight} of them lost the light flag, and each one ` +
                `now uses a regular load-order slot. A Vortex purge under ` +
                `copy deployment does exactly this.`
              : "."),
      detail: wrong
        .slice(0, 5)
        .map((p) => `${p.name} should be ${p.light ? "light" : "regular"}`),
      affectedCount: wrong.length,
      /**
       * Healable WITHOUT the .ehcoll, which is what makes it worth offering:
       * the receipt carries the name and the flag, and the repair needs
       * nothing else. A user whose game stopped starting after a purge gets a
       * button rather than a reinstall.
       */
      ...(wrong.length > 0
        ? {
            heal: {
              action: "restore-light-flags" as const,
              label: `Restore ${wrong.length} ESL flag${wrong.length === 1 ? "" : "s"}`,
            },
          }
        : {}),
    });
  }

  // ── who wins each contested file ─────────────────────────────────────
  checks.push(deployWinnersCheck(obs.deployWinners));

  // ── mirrored mods in the curator's layout ────────────────────────────
  checks.push(mirrorLayoutCheck(obs.mirrorLayout));

  // ── mod rules ────────────────────────────────────────────────────────
  const appliedRules = receipt.rulesApplication?.appliedRuleCount;
  checks.push(
    countCheck({
      id: "mod-rules",
      title: "Mod rules",
      applied: appliedRules,
      current: obs.currentModRuleCount,
      noun: "mod rule",
      healAction: "reapply-rules",
      healLabel: "Re-apply the collection's mod rules",
    }),
  );

  /**
   * ─── USERLIST: TWO COUNTS, TWO CHECKS ───────────────────────────────
   * Collapsing them compared `appliedRuleCount` against the number of plugin
   * ENTRIES, and a collection that assigns groups without setting ordering
   * rules then reported every one of its own entries as the user's addition.
   * Measured on a real tester's receipt: 501 group assignments, 0 rules, 501
   * entries present — reported as "501 LOOT rules have been added since
   * installing", with nothing whatever wrong.
   *
   * Both cures are the same button; the diagnosis is what had to split.
   */
  checks.push(
    countCheck({
      id: "userlist",
      title: "LOOT ordering rules",
      applied: receipt.userlistApplication?.appliedRuleCount,
      current: obs.currentUserlistRuleCount,
      noun: "LOOT ordering rule",
      healAction: "reapply-userlist",
      healLabel: "Re-apply the collection's LOOT rules",
    }),
  );
  checks.push(
    countCheck({
      id: "userlist-groups",
      title: "LOOT group assignments",
      applied: receipt.userlistApplication?.appliedGroupAssignmentCount,
      current: obs.currentUserlistGroupAssignmentCount,
      noun: "LOOT group assignment",
      healAction: "reapply-userlist",
      healLabel: "Re-apply the collection's LOOT rules",
    }),
  );

  if (obs.nativeOnDisk !== undefined) checks.push(assessNativeOnDisk(obs.nativeOnDisk));
  return checks;
}

/**
 * Rules and userlist share a shape: a count we applied against a count that is
 * there now.
 *
 * Counting is a WEAK check and the wording says so rather than implying a
 * byte-level comparison. A rule swapped for a different rule keeps the count
 * identical, so this catches removal and addition, not substitution. Claiming
 * more than that would be the kind of false green this project keeps finding.
 */
function countCheck(args: {
  id: HealthCheckId;
  title: string;
  applied: number | undefined;
  current: number | undefined;
  noun: string;
  healAction: HealAction;
  healLabel: string;
}): HealthCheck {
  const { applied, current } = args;
  if (applied === undefined) {
    return {
      id: args.id,
      title: args.title,
      status: "unknown",
      summary: `This install did not record ${args.noun}s, so there is nothing to compare against.`,
      detail: [],
      affectedCount: 0,
    };
  }
  if (current === undefined) {
    return {
      id: args.id,
      title: args.title,
      status: "unknown",
      summary: `Could not read the current ${args.noun}s.`,
      detail: [],
      affectedCount: 0,
    };
  }
  if (current === applied) {
    return {
      id: args.id,
      title: args.title,
      status: "healthy",
      summary: `All ${applied} ${args.noun}s the collection applied are still set.`,
      detail: [],
      affectedCount: 0,
    };
  }

  /**
   * ─── MORE THAN THE COLLECTION SET IS NOT THE COLLECTION DRIFTING ──────
   * This returned `drifted` for any difference, so a player who added
   * rules of their own on top of the collection's saw the check go orange —
   * "34 mod rules have been added since installing" — with a Re-apply button
   * under it. Reported from the community, 2026-09-22: "make it so
   * additional mod rules don't flag in EH unless they mess with the
   * collection … it just likes to yell at me for adding extra".
   *
   * The button could never clear it, either: re-applying replaces only a
   * player rule that contradicts the collection's on the same pair of mods,
   * and never removes an addition. So the player pressed it, still had 34
   * extra rules, and still saw red — the same endless press the rules cure
   * had before it learned to replace contradictions at all.
   *
   * ─── WHY THIS LOSES NO DETECTION ──────────────────────────────────────
   * The check counts, and it already calls an EQUAL count healthy while
   * admitting a rule replaced by another would look unchanged. A higher
   * count is the same kind of evidence: nothing in it shows a loss. And the
   * one thing that might hide under it — ours removed, more of theirs added
   * — was invisible before this change too; it was simply mislabelled as
   * "added". Only a DROP is evidence that a collection rule went away, so a
   * drop is the only thing flagged.
   *
   * Whether an added rule CONTRADICTS the collection is the question the
   * player actually asked, and counts cannot answer it — that needs the
   * rules themselves. Said plainly in the detail rather than implied.
   */
  if (current > applied) {
    const added = current - applied;
    return {
      id: args.id,
      title: args.title,
      status: "healthy",
      summary:
        `All ${applied} ${args.noun}s the collection applied are still ` +
        `counted, plus ${added} of your own.`,
      detail: [
        `Applied at install: ${applied}`,
        `Set right now: ${current}`,
        `Adding ${args.noun}s of your own does not change the collection. ` +
          `This check counts ${args.noun}s, so it cannot tell whether one of ` +
          `yours overrides one of the collection's — only a drop in the count ` +
          `shows that one went away.`,
      ],
      affectedCount: 0,
    };
  }

  const lost = applied - current;
  return {
    id: args.id,
    title: args.title,
    status: "drifted",
    summary: `${lost} of ${applied} ${args.noun}s are gone.`,
    detail: [
      `Applied at install: ${applied}`,
      `Set right now: ${current}`,
      "Counts only — a rule replaced by a different rule would look unchanged.",
    ],
    affectedCount: lost,
    heal: { action: args.healAction, label: args.healLabel },
  };
}

/** Roll the checks up into one verdict for the header. */
export function overallHealth(checks: readonly HealthCheck[]): {
  status: HealthStatus;
  headline: string;
  problems: number;
} {
  const problems = checks.filter(
    (c) => c.status === "broken" || c.status === "drifted",
  );
  if (problems.some((c) => c.status === "broken")) {
    return {
      status: "broken",
      headline: "This collection is not intact",
      problems: problems.length,
    };
  }
  if (problems.length > 0) {
    return {
      status: "drifted",
      headline: "Mostly intact, with drift",
      problems: problems.length,
    };
  }
  // "Everything we CHECKED is fine" — an unknown is not a pass, and saying so
  // is the difference between a health check and a reassurance machine.
  if (checks.some((c) => c.status === "unknown")) {
    return {
      status: "unknown",
      headline: "Healthy so far — some checks have not run",
      problems: 0,
    };
  }
  return {
    status: "healthy",
    headline: "Identical to the day it was installed",
    problems: 0,
  };
}

/**
 * Why healing must not run right now, or `undefined` when it may.
 *
 * Every heal action re-runs a step of the install pipeline, and those steps
 * mutate Vortex: they install mods, flip enabled state, clear and rewrite the
 * user's rules, rewrite the plugin order. Doing that WHILE the driver is doing
 * the same thing is how a collection gets corrupted in a way no verification
 * would catch afterwards, because both halves would look individually correct.
 *
 * Only the `installing` phase is mutating. Loading, previewing and choosing
 * are read-only, so blocking those would be superstition rather than safety.
 *
 * Deliberately fails to BLOCKED on an unrecognised shape: if we cannot tell
 * what the installer is doing, the safe answer is not to also start writing.
 */
/**
 * ─── `kind` IS REQUIRED HERE ON PURPOSE ────────────────────────────────
 * It used to be `{ kind?: unknown }`, and optional is what made this
 * unfalsifiable. The Doctor called it with the install session's SNAPSHOT —
 * `{ state, errorSeq }` — whose `kind` lives one level down on `.state`.
 * An absent optional property satisfies that type, so nothing complained,
 * `kind` was `undefined` on every render, and the guard below returned
 * "cannot tell" forever.
 *
 * The whole healing feature was disabled by it: all seven repair buttons read
 * "Install in progress" on a machine with nothing installing, and the page
 * still looked like it was working — a diagnosis, a health score, and every
 * cure greyed out with a plausible reason.
 *
 * Required means the snapshot no longer typechecks and the caller has to say
 * `.state`. `unknown` rather than `string` keeps the runtime guard honest:
 * this is called with data from a UI singleton, so a non-string `kind` is
 * still worth refusing rather than assuming.
 */
export function healingBlockedReason(
  installState: { kind: unknown } | undefined,
): string | undefined {
  if (installState === undefined) return undefined;
  const kind = installState.kind;
  if (typeof kind !== "string") {
    return "Cannot tell whether an install is running, so healing is paused.";
  }
  if (kind === "installing") {
    return (
      "An install is running right now. Healing re-runs steps of the same " +
      "pipeline, and two of them writing at once is how a collection gets " +
      "quietly corrupted — wait for it to finish."
    );
  }
  return undefined;
}
