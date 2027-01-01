/**
 * Install wizard engine — pure async helpers for the install page's loading
 * and install sequence, reporting progress via callbacks instead of
 * `showDialog`.
 *
 * Each helper here is a leaf — it calls into `core/` and returns a
 * value (or throws). The `InstallPage` orchestrates them by chaining
 * the helpers together and dispatching wizard reducer actions in
 * between.
 *
 * The sequence was first written for the toolbar action
 * (`installCollectionAction.ts`) and duplicated here rather than shared,
 * because that flow was coupled to its dialogs. The action was removed on
 * 2026-09-15, so this is now the only copy.
 */

import { readVariantChoices } from "../../../core/installer/playerVariants";
import { resumeCandidates } from "../../../core/installer/resumeSources";
import { discoveredStore } from "../../../core/comparePlugins";
import { selectors, util } from "@nexusmods/vortex-api";
import type { types } from "@nexusmods/vortex-api";

import {
  AbortError,
  enrichModsWithArchiveHashes,
} from "../../../core/archiveHashing";
import {
  getActiveGameId,
  getActiveProfileIdFromState,
  getModsForGame,
} from "../../../core/getModsListForProfile";
import { readReceipt } from "../../../core/installLedger";
import type { AvailableDownload } from "../../../types/installPlan";
import {
  type ReadEhcollResult,
  readEhcoll,
} from "../../../core/manifest/readEhcoll";
import { enrichInstalledModsWithStagingSetHashes } from "../../../core/resolver/enrichStagingSetHashes";
import { withoutFolderlessMods } from "../../../core/resolver/folderlessMods";
import { listInstallAttempts } from "../../../core/installer/attemptRecord";
import { listInterruptedInstalls } from "../../../core/installer/installMarker";
import { logInstallPlan } from "../../../core/resolver/logInstallPlan";
import { resolveInstallPlan } from "../../../core/resolver/resolveInstallPlan";
// Shared with the Vortex action pipeline in src/actions. It used to live here
// as a private helper, and the other pipeline kept passing `undefined` — see
// the module docblock for why one copy is the only fix that cannot be half
// applied.
import { scanAvailableDownloads } from "../../../core/resolver/scanAvailableDownloads";
import {
  buildUserSideState,
  pickInstallTarget,
  receiptProfileStillExists,
  resumableProfileFromAttempts,
  resolveDeploymentMethod,
  resolveEnabledExtensions,
  resolveGameVersion,
  resolveProfileName,
  resolveVortexVersion,
} from "../../../core/resolver/userState";
import type { SupportedGameId } from "../../../types/ehcoll";
import type { InstallReceipt } from "../../../types/installLedger";
import { nexusCollectionOfDownload } from "../../../core/nexus/collectionRevision";
import type { InstallPlan } from "../../../types/installPlan";
import { getVortexUserDataPath } from "../../../core/paths";
import { getEventHorizonDir } from "../../../core/paths/appDataPaths";
import {
  extractPresentation,
  type ShownPresentation,
} from "../../../core/presentation/presentationCache";
import { ehLog } from "../../../core/logging/ehLog";
import * as path from "path";
import type { RuntimeFinding } from "../../../core/runtime/detectRuntimes";
import type { EnvironmentReport } from "../../../core/environment/preflight";

const SUPPORTED_GAME_IDS: ReadonlySet<string> = new Set<SupportedGameId>([
  "skyrimse",
  "fallout3",
  "falloutnv",
  "fallout4",
  "starfield",
]);

export interface LoadProgressEvents {
  onPhase: (phase: import("./state").LoadingPhase, hashCount?: number) => void;
  /**
   * Live "X / Y" hashing counter. Called once per mod as its archive
   * hash completes (or is skipped). Always paired with phase ===
   * "hashing-mods".
   */
  onHashProgress?: (
    done: number,
    total: number,
    currentItem: string,
  ) => void;
}

/**
 * A FATAL 7-Zip verdict, carried out of the loading pipeline so the install
 * can be refused later without re-checking. See PreviewBundle.extractorBlocked.
 */
export interface ExtractorBlocked {
  message: string;
  steps: string[];
  /** Mods that still need unpacking — zero means the block does not apply. */
  toUnpack: number;
}

export type LoadOutcome =
  | {
      kind: "stale-receipt";
      ehcoll: ReadEhcollResult;
      receipt: InstallReceipt;
      appDataPath: string;
    }
  | {
      kind: "ready";
      ehcoll: ReadEhcollResult;
      receipt: InstallReceipt | undefined;
      plan: InstallPlan;
      appDataPath: string;
      extractorBlocked?: ExtractorBlocked;
      /**
       * System runtimes the machine is missing, or that could not be checked.
       *
       * Reported, never blocking. A missing VC++ redistributable does not stop
       * a single mod installing — it stops xEdit, ENB and the script-extender
       * plugins from working afterwards, with no message naming the cause. So
       * the right moment to say it is BEFORE the install, and the right shape
       * is a warning the player can act on, not a refusal.
       */
      runtimeFindings?: RuntimeFinding[];
      /** Whether this PC can run the collection at all. See PreviewBundle.environment. */
      environment?: EnvironmentReport;
      /** How the collection presents itself, extracted and checked. See PreviewBundle.presentation. */
      presentation?: ShownPresentation;
    };

/**
 * Run everything from "user picked a file" through to "we have a
 * plan ready for preview", emitting phase events along the way.
 *
 * Throws on any error — the caller (InstallPage) catches and routes
 * the error into the wizard's `set-error` action so the global
 * ErrorReportModal opens.
 */
export async function runLoadingPipeline(args: {
  api: types.IExtensionApi;
  zipPath: string;
  events: LoadProgressEvents;
  signal?: AbortSignal;
}): Promise<LoadOutcome> {
  const { api, zipPath, events, signal } = args;
  const checkAbort = (): void => {
    if (signal?.aborted) {
      throw new AbortError("Loading cancelled by user");
    }
  };

  // ── 1. read .ehcoll ───────────────────────────────────────────────
  checkAbort();
  events.onPhase("reading-package");
  const ehcoll = await readEhcoll(zipPath);
  const { manifest } = ehcoll;
  const presentation = await showPresentation(zipPath, manifest);

  // ── 2. early game-id gate ────────────────────────────────────────
  checkAbort();
  events.onPhase("checking-game");
  const state = api.getState();
  const activeGameId = getActiveGameId(state);
  if (!activeGameId) {
    throw new Error(
      "No active game in Vortex. Switch to the game this collection targets, then retry.",
    );
  }
  if (!SUPPORTED_GAME_IDS.has(activeGameId)) {
    throw new Error(
      `Active game "${activeGameId}" is not supported by Event Horizon. ` +
        `Supported: ${Array.from(SUPPORTED_GAME_IDS).join(", ")}.`,
    );
  }
  if (manifest.game.id !== activeGameId) {
    throw new Error(
      `This collection is for "${manifest.game.id}" but the active game is "${activeGameId}". ` +
        `Switch to "${manifest.game.id}" in Vortex's game selector and retry.`,
    );
  }
  const activeProfileId = getActiveProfileIdFromState(state, activeGameId);
  if (!activeProfileId) {
    throw new Error(`No profile found for game "${activeGameId}".`);
  }

  // ── 2b. preflight: can VORTEX unpack archives? ───────────────────
  // Event Horizon no longer needs 7z to read the package, but Vortex needs it
  // to install every mod inside it, and on a Wine/Proton prefix that is the
  // component most likely to be broken. Discovering it forty minutes into a
  // 954-mod install reads as "this collection is broken" rather than "this
  // prefix is missing a runtime", and sends the curator chasing a package
  // that was never at fault.
  //
  // Placed after the game gate deliberately: by here the package is known to
  // be real and for the right game, so the warning is worth the interruption.
  // Warns on anything survivable; a FATAL verdict (extraction itself broken)
  // comes back here and rides along in the bundle so startInstall can refuse.
  const extractorFatal = await warnIfSevenZipBroken(api);

  // ── 3. read receipt ──────────────────────────────────────────────
  checkAbort();
  events.onPhase("reading-receipt");
  const appDataPath = getVortexUserDataPath();
  const receipt = await readReceipt(appDataPath, manifest.package.id);

  // Stale-receipt detection (H2 in the retired toolbar action's flow).
  if (receipt !== undefined) {
    if (!profileExistsInState(state, receipt.vortexProfileId)) {
      return { kind: "stale-receipt", ehcoll, receipt, appDataPath };
    }
  }

  // ── 4. snapshot pipeline (hash archive bytes) ────────────────────
  checkAbort();
  /**
   * ─── THE POOL, NOT THE ACTIVE PROFILE ─────────────────────────────
   * "Do you already have this mod?" is a question about Vortex's per-game
   * mod pool. Reading it through the active profile answered "is it enabled
   * where you happen to be standing", and on a resume that profile is often
   * new or someone else's — so the candidate list was empty and everything
   * was reinstalled. See getModsForGame.
   */
  // A pool entry whose staging folder is gone has no files: never adopt or
  // carry it (1,674 of them after a staging-folder Reinitialize, 11-22).
  const rawMods = withoutFolderlessMods(
    state,
    activeGameId,
    getModsForGame(state, activeGameId, activeProfileId),
    "install-preview",
  );
  events.onPhase("hashing-mods", rawMods.length);
  const archiveHashed = await hashInstalledArchives(state, activeGameId, rawMods, {
    signal,
    onProgress: (done, total, mod) => {
      events.onHashProgress?.(done, total, mod.name);
    },
  });

  // ── 4b. staging-set-hash enrichment ──────────────────────────────
  // Cheap no-op when the manifest has no archive-less external mods.
  // For mods Vortex didn't retain the archive of (manual installs,
  // sideloads, archives the user purged), this is the only identity
  // oracle the resolver can match on.
  checkAbort();
  events.onPhase("hashing-staging");
  const installedMods = await enrichInstalledModsWithStagingSetHashes(
    state,
    activeGameId,
    manifest,
    archiveHashed,
    {
      signal,
      onProgress: (done, total, mod) => {
        events.onHashProgress?.(done, total, mod.name);
      },
    },
  );

  // ── 4c. what is already in the download folder ───────────────────
  checkAbort();
  events.onPhase("scanning-downloads");
  const availableDownloads = await scanAvailableDownloads({
    api,
    gameId: activeGameId,
    appDataPath,
    ...(signal !== undefined ? { signal } : {}),
    onProgress: (done, total, name) => {
      events.onHashProgress?.(done, total, name);
    },
  });

  // ── 5. resolve plan ──────────────────────────────────────────────
  checkAbort();
  events.onPhase("resolving-plan");
  const activeProfileName =
    resolveProfileName(state, activeProfileId) ?? activeProfileId;

  const userState = buildUserSideState({
    gameId: activeGameId,
    gameVersion: resolveGameVersion(state, activeGameId),
    vortexVersion: resolveVortexVersion(state),
    deploymentMethod: resolveDeploymentMethod(state, activeGameId),
    ...(discoveredStore(state, activeGameId) !== undefined
      ? { store: discoveredStore(state, activeGameId)! }
      : {}),
    enabledExtensions: resolveEnabledExtensions(state),
    activeProfileId,
    activeProfileName,
    installedMods,
    receipt,
    availableDownloads,
    externalDependencyState: undefined,
    variantChoices: await readVariantChoices(manifest.package.id),
  });

  const installTarget = pickInstallTarget(
    manifest,
    receipt,
    activeProfileId,
    activeProfileName,
    // Continue the profile an interrupted attempt was filling, rather than
    // forking a new one on every restart.
    resumableProfileFromAttempts(
      state,
      activeGameId,
      manifest.package.id,
      manifest.package.version,
      /**
       * Markers as well as attempts. A KILLED run — force-quit, power loss —
       * writes no attempt, because no `finally` runs; its marker survives
       * with the profile id in it, and nothing read it. That is the case the
       * marker was written for.
       */
      resumeCandidates(
        await listInstallAttempts(appDataPath),
        await listInterruptedInstalls(appDataPath),
      ),
    ),
    // Whether the profile the RECEIPT names still exists. Decides whether a
    // same-version re-run installs where the collection actually lives, or
    // merges it into whatever profile the user happens to be standing on.
    receiptProfileStillExists(state, activeGameId, receipt),
    // Which REVISION this package is, when it came from a collection page.
    // The version string is the curator's to retype; the revision is not, and
    // a republished revision that kept its version used to move the player
    // onto the destructive in-place path without anything noticing.
    incomingRevisionOf(state, zipPath),
  );

  const plan = resolveInstallPlan(manifest, userState, installTarget);
  logInstallPlan(plan, userState, "wizard-preview");

  const runtimeFindings = await checkSystemRuntimes();
  checkAbort();
  events.onPhase("checking-environment");
  const environment = await checkEnvironment(api, activeGameId, manifest, signal);
  checkAbort();

  return {
    kind: "ready",
    ehcoll,
    receipt,
    plan,
    appDataPath,
    ...(presentation !== undefined ? { presentation } : {}),
    ...(runtimeFindings.length > 0 ? { runtimeFindings } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(extractorFatal !== undefined
      ? {
          extractorBlocked: {
            ...extractorFatal,
            // Mods already installed do not need unpacking, so a collection
            // that is entirely already-installed is still legitimately
            // installable with a dead extractor. Name the real number.
            toUnpack: plan.modResolutions.filter(
              (r) => !r.decision.kind.endsWith("already-installed"),
            ).length,
          },
        }
      : {}),
  };
}

/**
 * The collection's presentation, extracted into Event Horizon's cache and
 * checked against the manifest. Whatever goes wrong is logged and the preview
 * shows no presentation: how a collection looks never decides whether it
 * installs.
 */
async function showPresentation(
  zipPath: string,
  manifest: ReadEhcollResult["manifest"],
): Promise<ShownPresentation | undefined> {
  const presentation = manifest.package.presentation;
  if (presentation === undefined) return undefined;
  try {
    const { shown, warnings } = await extractPresentation({
      zipPath,
      packageId: manifest.package.id,
      version: manifest.package.version,
      presentation,
      cacheRoot: getEventHorizonDir("presentation"),
    });
    if (warnings.length > 0) {
      ehLog("warn", "install.presentation.partial", { count: warnings.length, warnings });
    }
    return shown;
  } catch (err) {
    ehLog("warn", "install.presentation.failed", { err });
    return undefined;
  }
}

/**
 * Ask the machine which Microsoft runtimes it has.
 *
 * Never throws and never blocks: this is advisory, and a preflight that can
 * fail an install over its own inability to read a registry key would be
 * worse than not having it. A probe that cannot answer produces `unknown`
 * findings, which the report keeps separate from "missing".
 */
async function checkSystemRuntimes(): Promise<RuntimeFinding[]> {
  try {
    const [{ detectRuntimes }, { nodeRuntimeProbeDeps }] = await Promise.all([
      import("../../../core/runtime/detectRuntimes"),
      import("../../../core/runtime/nodePrereqDeps"),
    ]);
    const findings = await detectRuntimes(nodeRuntimeProbeDeps());
    ehLog("info", "preflight.runtimes", {
      findings: findings.map((f) => `${f.id}=${f.status}`),
    });
    return findings;
  } catch (err) {
    ehLog("warn", "preflight.runtimes.failed", { err });
    return [];
  }
}

/**
 * Re-resolve a plan after the user explicitly accepted a stale
 * receipt. We rebuild the `userState` and `installTarget` exactly
 * like `runLoadingPipeline`, but skip the stale-receipt detection
 * branch and use whatever the user told us to use.
 */
export async function runLoadingPipelineWithReceipt(args: {
  api: types.IExtensionApi;
  zipPath: string;
  ehcoll: ReadEhcollResult;
  receipt: InstallReceipt | undefined;
  appDataPath: string;
  events: LoadProgressEvents;
  signal?: AbortSignal;
}): Promise<{
  ehcoll: ReadEhcollResult;
  receipt: InstallReceipt | undefined;
  plan: InstallPlan;
  appDataPath: string;
  extractorBlocked?: ExtractorBlocked;
  /** Same advisory findings as the first pass — see PreviewBundle. */
  runtimeFindings?: RuntimeFinding[];
  environment?: EnvironmentReport;
  presentation?: ShownPresentation;
}> {
  const { api, ehcoll, receipt, appDataPath, events, signal, zipPath } = args;
  const { manifest } = ehcoll;
  const presentation = await showPresentation(args.zipPath, manifest);
  // Re-checked here rather than carried from the first pass: this is the
  // stale-receipt re-run, and skipping it would leave one route into the
  // confirm step with no extractor verdict at all — an ungated back door.
  const extractorFatal = await warnIfSevenZipBroken(api);
  const checkAbort = (): void => {
    if (signal?.aborted) {
      throw new AbortError("Loading cancelled by user");
    }
  };

  checkAbort();
  events.onPhase("checking-game");
  const state = api.getState();
  const activeGameId = getActiveGameId(state);
  if (!activeGameId || manifest.game.id !== activeGameId) {
    throw new Error(
      `Active game must be "${manifest.game.id}" but is "${activeGameId}".`,
    );
  }
  const activeProfileId = getActiveProfileIdFromState(state, activeGameId);
  if (!activeProfileId) {
    throw new Error(`No profile found for game "${activeGameId}".`);
  }

  checkAbort();
  /**
   * ─── THE POOL, NOT THE ACTIVE PROFILE ─────────────────────────────
   * "Do you already have this mod?" is a question about Vortex's per-game
   * mod pool. Reading it through the active profile answered "is it enabled
   * where you happen to be standing", and on a resume that profile is often
   * new or someone else's — so the candidate list was empty and everything
   * was reinstalled. See getModsForGame.
   */
  // A pool entry whose staging folder is gone has no files: never adopt or
  // carry it (1,674 of them after a staging-folder Reinitialize, 11-22).
  const rawMods = withoutFolderlessMods(
    state,
    activeGameId,
    getModsForGame(state, activeGameId, activeProfileId),
    "install-preview",
  );
  events.onPhase("hashing-mods", rawMods.length);
  const archiveHashed = await hashInstalledArchives(state, activeGameId, rawMods, {
    signal,
    onProgress: (done, total, mod) => {
      events.onHashProgress?.(done, total, mod.name);
    },
  });

  checkAbort();
  events.onPhase("hashing-staging");
  const installedMods = await enrichInstalledModsWithStagingSetHashes(
    state,
    activeGameId,
    manifest,
    archiveHashed,
    {
      signal,
      onProgress: (done, total, mod) => {
        events.onHashProgress?.(done, total, mod.name);
      },
    },
  );

  // Same scan as the first-run path. Both pipelines need it: this one is the
  // RESUME after a kept stale receipt, which is exactly the case where the
  // download folder is most likely to already hold what we are about to ask
  // Nexus for.
  checkAbort();
  events.onPhase("scanning-downloads");
  const availableDownloads = await scanAvailableDownloads({
    api,
    gameId: activeGameId,
    appDataPath,
    ...(signal !== undefined ? { signal } : {}),
    onProgress: (done, total, name) => {
      events.onHashProgress?.(done, total, name);
    },
  });

  checkAbort();
  events.onPhase("resolving-plan");
  const activeProfileName =
    resolveProfileName(state, activeProfileId) ?? activeProfileId;

  const userState = buildUserSideState({
    gameId: activeGameId,
    gameVersion: resolveGameVersion(state, activeGameId),
    vortexVersion: resolveVortexVersion(state),
    deploymentMethod: resolveDeploymentMethod(state, activeGameId),
    ...(discoveredStore(state, activeGameId) !== undefined
      ? { store: discoveredStore(state, activeGameId)! }
      : {}),
    enabledExtensions: resolveEnabledExtensions(state),
    activeProfileId,
    activeProfileName,
    installedMods,
    receipt,
    availableDownloads,
    externalDependencyState: undefined,
    variantChoices: await readVariantChoices(manifest.package.id),
  });

  const installTarget = pickInstallTarget(
    manifest,
    receipt,
    activeProfileId,
    activeProfileName,
    // Continue the profile an interrupted attempt was filling, rather than
    // forking a new one on every restart.
    resumableProfileFromAttempts(
      state,
      activeGameId,
      manifest.package.id,
      manifest.package.version,
      /**
       * Markers as well as attempts. A KILLED run — force-quit, power loss —
       * writes no attempt, because no `finally` runs; its marker survives
       * with the profile id in it, and nothing read it. That is the case the
       * marker was written for.
       */
      resumeCandidates(
        await listInstallAttempts(appDataPath),
        await listInterruptedInstalls(appDataPath),
      ),
    ),
    // Whether the profile the RECEIPT names still exists. Decides whether a
    // same-version re-run installs where the collection actually lives, or
    // merges it into whatever profile the user happens to be standing on.
    receiptProfileStillExists(state, activeGameId, receipt),
    // Which REVISION this package is, when it came from a collection page.
    // The version string is the curator's to retype; the revision is not, and
    // a republished revision that kept its version used to move the player
    // onto the destructive in-place path without anything noticing.
    incomingRevisionOf(state, zipPath),
  );

  const plan = resolveInstallPlan(manifest, userState, installTarget);
  logInstallPlan(plan, userState, "wizard-stale-receipt-rerun");

  // Re-checked, not carried: this is the stale-receipt re-run and it is a
  // separate route into the confirm step. Skipping it would leave one path
  // with no runtime verdict at all — the same ungated back door the extractor
  // check above exists to close.
  const runtimeFindings = await checkSystemRuntimes();
  checkAbort();
  events.onPhase("checking-environment");
  const environment = await checkEnvironment(api, activeGameId, manifest, signal);
  checkAbort();

  return {
    ehcoll,
    receipt,
    plan,
    appDataPath,
    ...(presentation !== undefined ? { presentation } : {}),
    ...(runtimeFindings.length > 0 ? { runtimeFindings } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(extractorFatal !== undefined
      ? {
          extractorBlocked: {
            ...extractorFatal,
            toUnpack: plan.modResolutions.filter(
              (r) => !r.decision.kind.endsWith("already-installed"),
            ).length,
          },
        }
      : {}),
  };
}

/**
 * The environment preflight for the preview: is the game managed, has it been
 * started once, can its executables load their DLLs, is it outside Program
 * Files, and is its folder a clean game.
 *
 * Fails OPEN: a preflight that crashed must not stop a working install. The
 * install gate re-runs the blocking checks anyway, and the crash is logged.
 */
async function checkEnvironment(
  api: types.IExtensionApi,
  gameId: string,
  manifest: ReadEhcollResult["manifest"],
  signal: AbortSignal | undefined,
): Promise<EnvironmentReport | undefined> {
  try {
    const [{ gatherPreflightFacts }, { runEnvironmentPreflight }] = await Promise.all([
      import("../../../core/environment/vortexEnvironment"),
      import("../../../core/environment/preflight"),
    ]);
    const facts = gatherPreflightFacts({
      state: api.getState(),
      gameId,
      externalDependencies: manifest.externalDependencies,
      ...(manifest.gameIni !== undefined ? { gameIni: manifest.gameIni } : {}),
      ownedMasters: { recorded: manifest.game.userOwnedMasters, titles: manifest.game.userOwnedMasterTitles },
      ...(manifest.game.requiredLanguage !== undefined ? { requiredLanguage: manifest.game.requiredLanguage } : {}),
      // An update of the collection already installed keeps MCM's player settings.
      keepPlayerSettings: (await readReceipt(getVortexUserDataPath(), manifest.package.id)) !== undefined,
      generatedFolders: (await import("../../../core/volatileFiles")).generatedFolderPrefixes(manifest.mods),
    });
    return await runEnvironmentPreflight(facts, {
      scanFolder: true,
      context: "install-preview",
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    ehLog("warn", "environment.preflight.crashed", {
      context: "install-preview",
      gameId,
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Tell the user if Vortex's own extractor is broken, then carry on.
 *
 * Every failure here is swallowed on purpose. This runs before an install and
 * is not a gate: a preflight that throws would turn "your prefix is missing a
 * runtime" — a warning the user can act on later — into a hard stop with no
 * way past it. The install can still legitimately succeed for a collection
 * whose mods are all already downloaded.
 */
export async function warnIfSevenZipBroken(
  api: types.IExtensionApi,
): Promise<{ message: string; steps: string[] } | undefined> {
  try {
    const { checkSevenZipHealth, describeSevenZipHealth } = await import(
      "../../../core/installer/checkSevenZipHealth"
    );
    const { looksLikeWine } = await import("../../../core/proton");
    const health = await checkSevenZipHealth();
    const advice = describeSevenZipHealth(health);
    if (advice === undefined) return undefined;

    // Logged as well as shown: the tester's log is what we get to read when a
    // remote install goes wrong, and a notification the user dismissed leaves
    // no trace at all.
    const { ehLog } = await import("../../../core/logging/ehLog");
    ehLog("warn", "sevenzip.preflight", {
      kind: health.kind,
      why: health.kind === "ok" ? undefined : health.why,
      wine: looksLikeWine(),
    });

    /**
     * ─── THE FIX LIVES ON THE OTHER SIDE OF THE PREFIX ────────────────────
     * The repair runs on the LINUX side, and Event Horizon is inside the Wine
     * prefix — it cannot reach out and run it. The extension also ships no
     * scripts (the published zip is dist/, assets/, info.json and a licence),
     * so there is nothing on a Nexus-installed machine to point at either.
     *
     * What actually helps is therefore the exact text to paste into a normal
     * terminal, in one click, rather than steps to transcribe from a dialog
     * by hand. The script finds the prefix itself, so no path has to be
     * filled in here — and it only LOOKS until it is passed --apply.
     *
     * Offered on Wine only: on Windows this command is meaningless.
     */
    const fixCommand = [
      "# Event Horizon — repair Vortex's 7-Zip in its Wine/Proton prefix.",
      "# Run these on the LINUX side, in a normal terminal. Not inside Wine.",
      "git clone https://github.com/ReidenXerx/Event-Horizon.git",
      "bash Event-Horizon/scripts/setup-proton.sh",
      "# ^ looks only and changes nothing. It prints what it found, including",
      "#   whether 7-Zip can start at all. Then, only if it found something:",
      "bash Event-Horizon/scripts/setup-proton.sh --apply",
    ].join("\n");

    api.sendNotification?.({
      id: "eh-sevenzip-health",
      type: health.kind === "indeterminate" ? "info" : "warning",
      title: "Vortex's archive extractor",
      message: advice.message,
      actions: [
        {
          title: "What to do",
          action: () => {
            api.showDialog?.(
              "info",
              "Vortex cannot unpack mod archives",
              {
                text: [advice.message, "", ...advice.steps].join("\n"),
              },
              [{ label: "Close" }],
            );
          },
        },
        ...(looksLikeWine()
          ? [
              {
                title: "Copy fix command",
                action: (): void => {
                  void (async (): Promise<void> => {
                    const { writeToClipboard } = await import("../../clipboard");
                    const copied = await writeToClipboard(fixCommand);
                    // Says which happened. A copy button that silently did
                    // nothing is the failure this whole notification exists to
                    // avoid repeating, so the fallback SHOWS the text to copy
                    // by hand rather than leaving an empty clipboard.
                    api.sendNotification?.({
                      id: "eh-sevenzip-copy",
                      type: copied ? "success" : "warning",
                      title: copied
                        ? "Copied — paste it in a Linux terminal"
                        : "Could not copy to the clipboard",
                      message: copied
                        ? "Run it outside Wine. It only looks until you add --apply."
                        : "Use \"What to do\" and copy the command by hand.",
                      displayMS: 6000,
                    });
                  })();
                },
              },
            ]
          : []),
      ],
    });
    // Only a FATAL verdict is returned, and only that one blocks. A broken
    // `list` with working extraction is survivable — every listing path here
    // is native-first — and blocking on it would stop users who can install
    // perfectly well.
    return health.kind === "broken" && health.fatal
      ? { message: advice.message, steps: advice.steps }
      : undefined;
  } catch {
    // A preflight that fails must not become the failure.
    return undefined;
  }
}

function profileExistsInState(state: unknown, profileId: string): boolean {
  const profiles = (state as {
    persistent?: { profiles?: Record<string, unknown> };
  }).persistent?.profiles;
  if (!profiles) return false;
  return Object.prototype.hasOwnProperty.call(profiles, profileId);
}


/**
 * The Nexus collection revision a package file was downloaded as, or
 * undefined when it did not come from a collection page.
 *
 * Never throws: it decides which install target is picked, and a lookup that
 * fails must fall back to the version comparison rather than take the install
 * down with it.
 */
function incomingRevisionOf(
  state: types.IState,
  zipPath: string,
): number | undefined {
  try {
    return nexusCollectionOfDownload(state, zipPath, (gameId) =>
      selectors.downloadPathForGame(state, gameId),
    )?.revisionNumber;
  } catch {
    return undefined;
  }
}

/**
 * ─── HASH WITH THE SAME PERSISTENT CACHE THE BUILD USES ──────────────────
 * The install preview hashed every installed mod's archive from scratch on
 * every open: a re-run after a failed install, a resume, every update. For a
 * 1,021-mod collection that is tens of gigabytes read again to learn hashes
 * that did not change (ladiesnightmare9420, Ivy Rev 12, 2026-10-08: "Hashing
 * your installed mods" at 10/1021 on the re-run). The build has kept a cache
 * keyed by path, size, mtime AND ctime all along (archiveFileCacheKey); a hit
 * is only possible for a file that has not been touched. Saved even when the
 * rest of the install later fails, which is exactly when the re-run comes.
 */
async function hashInstalledArchives(
  state: Parameters<typeof enrichModsWithArchiveHashes>[0],
  gameId: string,
  mods: Parameters<typeof enrichModsWithArchiveHashes>[2],
  options: {
    signal?: AbortSignal | undefined;
    onProgress: NonNullable<Parameters<typeof enrichModsWithArchiveHashes>[3]>["onProgress"];
  },
): ReturnType<typeof enrichModsWithArchiveHashes> {
  const { loadArchiveHashCache, makeHashLookup, mergeHashes, saveArchiveHashCache } = await import(
    "../../../core/archiveHashCache"
  );
  const ehDir = path.join(getVortexUserDataPath(), "event-horizon");
  const cache = await loadArchiveHashCache(ehDir);
  const reuse = makeHashLookup(cache);
  /**
   * Saved DURING the pass too, at most once a minute: when a read stalls the
   * screen asks for a Vortex restart (owner, 2026-10-08), and a restart never
   * reaches the `finally` below. What was hashed before it is kept.
   */
  let lastSave = Date.now();
  let saving = false;
  const saveSoFar = (): void => {
    if (saving || reuse.added.size === 0 || Date.now() - lastSave < 60_000) return;
    saving = true;
    lastSave = Date.now();
    void saveArchiveHashCache(ehDir, mergeHashes(cache, reuse.added, new Date().toISOString()))
      .catch((err) => ehLog("warn", "install.hash-cache.save-failed", { err: String(err) }))
      .finally(() => {
        saving = false;
      });
  };
  try {
    return await enrichModsWithArchiveHashes(state, gameId, mods, {
      hashCache: reuse.lookup,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      onProgress: (done, total, mod) => {
        saveSoFar();
        options.onProgress?.(done, total, mod);
      },
    });
  } finally {
    // Whatever was hashed is kept, finished or stopped: the next open reuses it.
    if (reuse.added.size > 0) {
      await saveArchiveHashCache(ehDir, mergeHashes(cache, reuse.added, new Date().toISOString())).catch((err) =>
        ehLog("warn", "install.hash-cache.save-failed", { err: String(err) }),
      );
    }
    ehLog("info", "install.hash-cache", { reused: reuse.hits, added: reuse.added.size });
  }
}
