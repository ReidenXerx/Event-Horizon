/**
 * What the control channel can do. One entry per verb; the server routes
 * `POST /v1/<verb>` here. Changes run one at a time; reads never wait.
 *
 * Every verb reuses the wrapper Event Horizon's own installer already relies
 * on (deployAndWait, switchToProfile, purgeGameDeployment, uninstallMods, the
 * install primitives), so the channel inherits their scars rather than
 * relearning them: deploy-mods takes its callback FIRST, a profile switch is
 * confirmed by state when its event is missed, a purge is bounded because
 * nothing else can settle it.
 *
 * ─── A SUCCESS IS A VERIFIED SUCCESS ────────────────────────────────────────
 * An agent must be able to act on `ok: true` without re-reading Vortex to
 * check. So every changing verb reads Vortex back after acting and fails with
 * a `*-unverified` / `*-incomplete` code when the result is not what it asked
 * for (a purge that left files, an install that is not "installed", a removal
 * that left a mod). What was checked is in `result.verified`. And every reply
 * carries `vortex`: the notifications Vortex raised while the command ran,
 * and any dialog left waiting for the user.
 *
 * Mutating verbs pass through `guards.ts` first. Removal is allowed (owner,
 * 2026-09-26) but only of the exact ids named, and every reply says which of
 * them Event Horizon installed: the NS-2 question is answered in the reply
 * even where the owner has chosen to override it.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { actions, selectors, util } from "@nexusmods/vortex-api";
import type { types } from "@nexusmods/vortex-api";

import { gameExecutable, purgeGameDeployment, readDiscovery } from "../environment/vortexEnvironment";
import { getActiveGameId } from "../getModsListForProfile";
import { deployAndWait } from "../installer/runInstall";
import { switchToProfile } from "../installer/profile";
import { deploymentInProgress } from "../installer/profileCleanup";
import {
  installFromExistingDownload,
  installNexusViaApi,
  uninstallMods,
} from "../installer/modInstall";
import type { VortexInstallerChoices } from "../installer/installerChoices";
import { adoptLocalArchive } from "../installer/adoptLocalArchive";
import {
  ACTION_SET_PLUGIN_ENABLED,
  applyPluginOrder,
  dispatchRaw,
  readEnabledState,
  toPluginId,
} from "../installer/applyPluginOrder";
import { readUserPluginsTxt } from "../installer/checkPluginOrder";
import { ACTION_SET_AUTOSORT_ENABLED, readsAutoSort } from "../installer/autoSort";
import { countMods, deployBudgetMs } from "../installer/timeBudgets";
import { looksLikeWine } from "../proton/detect";
import { listReceipts } from "../installLedger";
import { getCollectionsConfigDir, getEventHorizonDir, getVortexUserDataPath } from "../paths/appDataPaths";
import { iniLocationFor } from "../manifest/gameIni";
import { readPluginList } from "../curator/pluginPool";
import { readCuratorMods } from "../curator/readProfile";
import { vortexReportsUpdate, type CuratorMod } from "../curator/profileActions";
import { findSupersededMods, formatSize } from "../curator/cleanupPlan";
import { bucketArchives, checkCleanupRequest, type ArchiveBucket } from "../curator/cleanupSelection";
import { readDownloads } from "../curator/runCleanup";
import { getModArchivePath } from "../archiveHashing";
import { ehLog } from "../logging/ehLog";
import { vortexHalfStarted } from "../doctor/halfStartGuard";
import { collectDistinctModTypes } from "../deploymentManifest";
import { isProcessRunning } from "./gameProcess";
import { guardGameClosed, guardKnownMods, guardSetGamePath, type GuardResult } from "./guards";
import { continueDirection, fomodSummary, pickAppliesTo, readFomod, resolvePick, type FomodPick } from "./fomod";
import {
  allPluginEntries,
  annotateMasters,
  annotateTypes,
  describeBasic,
  describeModuleConfig,
  describePickCountProblem,
  notUsablePicks,
  pickCountProblems,
  publicDescription,
  type BasicDescription,
  type PickCountProblem,
  type FomodDescription,
} from "./installerDescribe";

import { ControlError } from "./controlError";
import { COLLECTION_VERBS } from "./collectionVerbs";
import { COLLECTION_INSTALL_VERBS } from "./collectionInstall";
import { installRootFor } from "../stagingPath";
import {
  CHOICE_WORDS,
  type Choice,
  clickDialogButton,
  type DeclaredLookup,
  describeExternalChanges,
  locateDefault,
  planAnswer,
  readChanges,
  volatileAnswer,
} from "./externalChanges";
import { declaredSet } from "../volatileFiles";
import { waitForPluginSortIdle, type SortIdleResult } from "./pluginSortIdle";
import { checkStarfieldPluginsTxt, hasProblems, snapshotStarfieldPluginsTxt } from "./starfieldPluginsTxt";
import { vortexBusy } from "./vortexBusy";
import { askOwner, CONSENT_TITLE_PREFIX } from "./ownerConsent";
import { enabledAfterReplace, mergeReplacement, pickReplaceTarget, readEnabled, type EnabledByProfile, type PoolMod } from "./safeReplace";
import { judgeCrash, parseCrashLog, type Owner } from "./diagnose";
import { noteGameActivation, waitForActivationToSettle } from "./activationSettle";
import {
  loadRestorePoints,
  planRestore,
  saveRestorePoint,
  summarizePoint,
  type RestorePoint,
  type UserlistPlugin,
} from "./restorePoints";

export { ControlError };

export type VerbBody = Record<string, unknown>;
export type Verb = {
  /** Changes the owner's setup: queued, and shown as a Vortex notification. */
  mutates: boolean;
  /** false: runs at once, beside the queue (it answers the command the queue is waiting on). */
  queue?: boolean;
  run: (api: types.IExtensionApi, body: VerbBody) => Promise<Record<string, unknown>>;
  /** One line for the notification, from the body and the result. */
  describe?: (body: VerbBody, result: Record<string, unknown>) => string;
  /** Changes the setup an agent can get wrong: a restore point is taken before it runs. */
  restorePoint?: boolean;
  /**
   * Honours `dryRun: true`: changes nothing and says what it would do. A
   * mutating verb without this refuses `dryRun` (runVerb) instead of quietly
   * doing the real thing — `install` before 0.2.103 and `cleanup.run` before
   * 0.2.158 both did (Fallout-collection, 2026-12-27: a dry-run cleanup deleted
   * 454 archives, 17.6 GB).
   */
  dryRun?: boolean;
};

// ─── small readers ─────────────────────────────────────────────────────────

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const isRecord = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

function need(body: VerbBody, key: string): string {
  const v = str(body[key]);
  if (v === undefined) throw new ControlError("bad-request", `"${key}" (string) is required.`);
  return v;
}

function needIds(body: VerbBody): string[] {
  const ids = body["modIds"];
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string" || x.length === 0)) {
    throw new ControlError("bad-request", `"modIds" must be a non-empty array of Vortex mod ids.`);
  }
  if (ids.length === 0) throw new ControlError("bad-request", `"modIds" is empty.`);
  return [...new Set(ids as string[])];
}

function enforce(g: GuardResult): void {
  if (!g.ok) throw new ControlError(g.code, g.message, 409);
}

function activeGame(api: types.IExtensionApi): string {
  const gameId = getActiveGameId(api.getState());
  if (gameId === undefined) throw new ControlError("no-game", "Vortex has no active game.", 409);
  return gameId;
}

function activeProfileId(api: types.IExtensionApi): string | undefined {
  const p = api.getState().settings?.profiles;
  return str(p?.activeProfileId) ?? str(p?.nextProfileId);
}

type ModRecord = {
  id: string;
  type?: string;
  state?: string;
  archiveId?: string;
  installationPath?: string;
  attributes?: Record<string, unknown>;
  rules?: unknown[];
};

function gamePathOf(api: types.IExtensionApi, gameId: string): string | undefined {
  return (api.getState() as { settings?: { gameMode?: { discovered?: Record<string, { path?: string }> } } }).settings
    ?.gameMode?.discovered?.[gameId]?.path;
}

function modPool(api: types.IExtensionApi, gameId: string): Record<string, ModRecord> {
  return ((api.getState() as { persistent?: { mods?: Record<string, Record<string, ModRecord>> } }).persistent?.mods?.[
    gameId
  ] ?? {}) as Record<string, ModRecord>;
}

type ProfileRecord = { id: string; name?: string; gameId?: string; modState?: Record<string, { enabled?: boolean }> };

function profiles(api: types.IExtensionApi): Record<string, ProfileRecord> {
  return ((api.getState() as { persistent?: { profiles?: Record<string, ProfileRecord> } }).persistent?.profiles ??
    {}) as Record<string, ProfileRecord>;
}

function needToDeploy(api: types.IExtensionApi, gameId: string): boolean {
  return (
    (api.getState() as { persistent?: { deployment?: { needToDeploy?: Record<string, boolean> } } }).persistent
      ?.deployment?.needToDeploy?.[gameId] === true
  );
}

async function gameRunning(api: types.IExtensionApi, gameId: string): Promise<{ running: boolean | undefined; exe?: string }> {
  const exe = gameExecutable(api.getState(), gameId, readDiscovery(api.getState(), gameId));
  if (exe === undefined) return { running: undefined };
  const exeName = path.basename(exe);
  return { running: await isProcessRunning(exeName), exe: exeName };
}

/** What Vortex's deploy reports right now ("Deploying: <mod>", percent), if anything. */
function deployProgress(api: types.IExtensionApi): { text?: string; percent?: number } | undefined {
  const p = (api.getState() as { session?: { base?: { progress?: { profile?: { deploying?: { text?: unknown; percent?: unknown } } } } } })
    ?.session?.base?.progress?.profile?.deploying;
  if (p === undefined || p === null) return undefined;
  return {
    ...(typeof p.text === "string" ? { text: p.text } : {}),
    ...(typeof p.percent === "number" ? { percent: p.percent } : {}),
  };
}

const describeProgress = (p: { text?: string; percent?: number } | undefined): string =>
  p === undefined ? "" : ` (${p.percent !== undefined ? `${p.percent}%` : "?"}${p.text !== undefined ? `: ${p.text}` : ""})`;

/**
 * Refuses a change that would queue behind a deployment Vortex is still
 * running. Fallout-collection, 2026-10-28: a deploy outlived the verb's 1800 s
 * wait and kept going in Vortex; a second deploy and then a mods.remove were
 * sent behind it, and the remove sat for 50 minutes with nothing saying why.
 */
function guardNotDeploying(api: types.IExtensionApi, what: string): void {
  if (!deploymentInProgress(api.getState())) return;
  const progress = deployProgress(api);
  throw new ControlError(
    "vortex-deploying",
    `Vortex is still deploying${describeProgress(progress)}, so ${what} would wait behind it. ` +
      `Retry when that deployment ends.`,
    409,
    progress !== undefined ? { progress } : {},
  );
}

async function guardClosed(api: types.IExtensionApi, gameId: string, body: VerbBody): Promise<void> {
  const g = await gameRunning(api, gameId);
  enforce(guardGameClosed({ running: g.running, exeName: g.exe, assumeGameClosed: body["assumeGameClosed"] === true }));
}

/**
 * Files Vortex has deployed for this game right now, across every mod type.
 * `undefined` when any manifest could not be read: an unreadable manifest is
 * "unknown", and the game-folder guard refuses on unknown. (The builder's
 * `captureDeploymentManifests` skips failures, which is right for a build
 * and wrong for a safety check.)
 */
export async function deployedFileCount(api: types.IExtensionApi, gameId: string): Promise<number | undefined> {
  let total = 0;
  for (const modType of collectDistinctModTypes(api.getState(), gameId)) {
    try {
      const m = (await util.getManifest(api, modType, gameId)) as { files?: unknown[] } | undefined;
      total += Array.isArray(m?.files) ? m.files.length : 0;
    } catch {
      return undefined;
    }
  }
  return total;
}

/** Which of these mods Event Horizon installed, per its receipts. Unknown reads as "not ours". */
async function ownership(gameId: string, modIds: readonly string[]): Promise<Record<string, "eh-installed" | "not-eh">> {
  const ours = new Set<string>();
  for (const r of await listReceipts(getVortexUserDataPath()).catch(() => [])) {
    if (r.gameId !== gameId) continue;
    for (const m of r.mods ?? []) if (m.ownership === "installed" && m.vortexModId) ours.add(m.vortexModId);
    for (const m of r.retiredMods ?? []) ours.add(m.vortexModId);
  }
  return Object.fromEntries(modIds.map((id) => [id, ours.has(id) ? "eh-installed" : "not-eh"]));
}

/** The game's mods as the Curator page reads them, enabled per the active profile. */
function curatorMods(api: types.IExtensionApi, gameId: string): CuratorMod[] {
  const enabled = new Set(
    Object.entries(enabledMap(api, activeProfileId(api)))
      .filter(([, s]) => s?.enabled === true)
      .map(([id]) => id),
  );
  return readCuratorMods(api.getState(), gameId, enabled);
}

function modName(m: ModRecord): string {
  const a = m.attributes ?? {};
  return str(a["customFileName"]) ?? str(a["name"]) ?? str(a["logicalFileName"]) ?? m.id;
}

function budget(api: types.IExtensionApi): number {
  return deployBudgetMs(countMods(api.getState()), { wine: looksLikeWine() });
}

// ─── Vortex's own voice: notifications and open dialogs ────────────────────

type VortexNotice = { id: string; type?: string; title?: string; message?: string };
type VortexDialog = { id: string; type?: string; title?: string; text?: string };

function notices(api: types.IExtensionApi): VortexNotice[] {
  const list = (api.getState() as { session?: { notifications?: { notifications?: unknown[] } } }).session
    ?.notifications?.notifications;
  return (Array.isArray(list) ? list : []).map((n) => {
    const x = n as Record<string, unknown>;
    return { id: String(x["id"]), type: str(x["type"]), title: str(x["title"]), message: str(x["message"]) };
  });
}

function openDialogs(api: types.IExtensionApi): VortexDialog[] {
  const list = (api.getState() as { session?: { notifications?: { dialogs?: unknown[] } } }).session?.notifications
    ?.dialogs;
  return (Array.isArray(list) ? list : []).map((d) => {
    const x = d as Record<string, unknown>;
    const c = (x["content"] ?? {}) as Record<string, unknown>;
    return {
      id: String(x["id"]),
      type: str(x["type"]),
      title: str(x["title"]),
      text: (str(c["text"]) ?? str(c["message"]) ?? str(c["bbcode"]))?.slice(0, 500),
    };
  });
}

/** The active game's mod id for a staging folder name (what the External Changes dialog lists). */
function modIdBySource(api: types.IExtensionApi): (source: string) => string | undefined {
  const state = api.getState() as { persistent?: { mods?: Record<string, Record<string, { installationPath?: string }>> } };
  const pool = state.persistent?.mods?.[getActiveGameId(api.getState()) ?? ""] ?? {};
  const byPath = new Map(Object.entries(pool).map(([id, m]) => [m?.installationPath ?? id, id]));
  return (source) => byPath.get(source);
}

/** Vortex's External Changes dialog as an agent reads it, or undefined when it is not open. */
/**
 * Every collection config's declared generated files, by Vortex mod id
 * (`externalMods[modId].volatileFiles`). Read loosely: a config this cannot
 * parse declares nothing, it is never an error here.
 */
async function readDeclaredVolatile(): Promise<DeclaredLookup> {
  const byMod = new Map<string, Set<string>>();
  const dir = getCollectionsConfigDir();
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    try {
      const raw = JSON.parse(await fs.promises.readFile(path.join(dir, name), "utf8")) as { externalMods?: unknown };
      if (!isRecord(raw.externalMods)) continue;
      for (const [modId, entry] of Object.entries(raw.externalMods as Record<string, unknown>)) {
        const list = isRecord(entry) ? (entry as { volatileFiles?: unknown }).volatileFiles : undefined;
        const set = Array.isArray(list) ? declaredSet(list.filter((p): p is string => typeof p === "string")) : undefined;
        if (set === undefined) continue;
        const into = byMod.get(modId) ?? new Set<string>();
        for (const k of set) into.add(k);
        byMod.set(modId, into);
      }
    } catch {
      continue;
    }
  }
  return (modId) => byMod.get(modId);
}

function externalChanges(api: types.IExtensionApi, declared?: DeclaredLookup): Record<string, unknown> | undefined {
  const state = api.getState();
  if (readChanges(state).length === 0) return undefined;
  const gameId = getActiveGameId(state) ?? "";
  let deployRoot: string | undefined;
  try {
    const discovered = readDiscovery(state, gameId).path;
    const game = util.getGame(gameId) as { queryModPath?: (p: string) => string } | undefined;
    const rel = discovered !== undefined ? game?.queryModPath?.(discovered) : undefined;
    deployRoot = discovered !== undefined && rel !== undefined ? path.resolve(discovered, rel) : undefined;
  } catch {
    deployRoot = undefined;
  }
  return describeExternalChanges(state, modIdBySource(api), locateDefault(installRootFor(state, gameId), deployRoot), declared);
}

/**
 * A deploy given `volatile` that Vortex stopped on External Changes: answers
 * `word` when every changed file is one a collection config declares
 * generated for its mod, else stops as before with those files marked.
 */
async function answerVolatile(api: types.IExtensionApi, word: Choice, stopped: ControlError): Promise<Record<string, unknown>> {
  const declared = await readDeclaredVolatile();
  const changes = readChanges(api.getState());
  const answer = volatileAnswer(changes, word, modIdBySource(api), declared);
  if (answer === undefined) {
    const shown = externalChanges(api, declared);
    throw new ControlError(
      "external-changes",
      `${stopped.message} Not answered with "${word}": only files a collection config lists in volatileFiles for their mod ` +
        `are answered by the deploy, and some here are not (declaredVolatile marks the ones that are).`,
      409,
      { ...(stopped.details ?? {}), externalChanges: shown },
    );
  }
  const result = await answerExternalChanges(api, answer);
  return { ...result, autoAnswered: { answer: word, files: Object.keys(answer.files) } };
}

/**
 * A deploy or purge Vortex paused on its External Changes dialog. Kept so the
 * answer can wait for the same run to finish and verify it.
 */
let pausedRun: { kind: "deploy" | "purge"; gameId: string; done: Promise<unknown> } | undefined;

/** When the last mutating verb ended, for `state`'s `vortex.busy`. */
let lastMutationEndedAt: number | undefined;

function busyNow(api: types.IExtensionApi): ReturnType<typeof vortexBusy> {
  const state = api.getState() as { session?: { base?: { activity?: Record<string, unknown> } } };
  const waitingFor = [
    ...openDialogs(api).map((d) => `dialog "${d.title ?? d.type ?? "untitled"}"`),
    ...(readFomod(api.getState()) !== undefined ? ["an installer (FOMOD) is open"] : []),
    ...(externalChanges(api) !== undefined ? ["External Changes"] : []),
  ];
  return vortexBusy({
    activity: state.session?.base?.activity,
    activityNotices: notices(api)
      .filter((n) => n.type === "activity")
      .map((n) => n.title ?? n.message ?? n.id),
    waitingFor,
    lastChangeAt: lastMutationEndedAt,
    now: Date.now(),
  });
}

/**
 * Runs a deploy or purge, and returns early with `external-changes` if Vortex
 * stops to ask about files changed outside it. Vortex's run stays paused on
 * the dialog, waiting for externalChanges.answer.
 */
async function unlessExternalChanges<T>(
  api: types.IExtensionApi,
  kind: "deploy" | "purge",
  gameId: string,
  run: Promise<T>,
): Promise<T> {
  let settled = false;
  const tracked = run.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  const paused = new Promise<"paused">((resolve) => {
    const tick = (): void => {
      if (settled) return;
      if (readChanges(api.getState()).length > 0) resolve("paused");
      else setTimeout(tick, 250);
    };
    setTimeout(tick, 250);
  });
  const first = await Promise.race([tracked.then((v) => ({ v })), paused]);
  if (first !== "paused") return first.v;
  pausedRun = { kind, gameId, done: tracked };
  throw new ControlError(
    "external-changes",
    `Vortex stopped the ${kind} to ask about mod files changed outside it (its External Changes dialog). ` +
      `The ${kind} is waiting: answer with externalChanges.answer (revert, save or newer), or cancel it.`,
    409,
    { externalChanges: externalChanges(api), [kind === "deploy" ? "deployWaiting" : "purgeWaiting"]: true },
  );
}

/**
 * Vortex's "An older version of this mod is already installed" dialog
 * (InstallManager.userVersionChoice, read out of app.asar). Its buttons are
 * "Cancel", "Update all profiles" (REPLACE: every profile moves to the new
 * file, including ones for another install of the game) and "Update current
 * profile" (alongside: both versions stay, only the active profile switches).
 *
 * It cannot be pre-answered from an extension (the batch context that would
 * remember a choice is not exported), so it is answered when it appears,
 * through the same `closeDialog` the button calls.
 */
export const OLDER_VERSION_TEXT = "An older version of this mod is already installed";
export const IF_EXISTING_ACTION: Record<string, string> = {
  alongside: "Update current profile",
  replace: "Update all profiles",
};

/**
 * The OTHER replace dialog: installing an archive whose mod is already in
 * the pool (InstallManager.queryUserReplace). "Install options" asks
 * Replace (every profile) or Install as variant; a variant then asks for a
 * name ("Install options - Name mod variant", input id "variant"). A variant
 * becomes mod `<oldId>+<name>`; Vortex disables the old variant in the
 * CURRENT profile only and leaves every other profile on it.
 */
export const REINSTALL_TITLE = "Install options";
export const REINSTALL_TEXT = "is already installed on your system";
export const VARIANT_NAME_TITLE = "Install options - Name mod variant";

/** The body key runVerb hands the install verb its throwaway variant name under. */
const REPLACE_LABEL = "__replaceLabel";

/**
 * gamebryo-plugin-management's question when plugins.txt changed on disk
 * (its loadOrder persistor's external-change callback, read out of
 * bundledPlugins/gamebryo-plugin-management/index.cjs). Buttons "Revert" and
 * "Keep"; anything but Keep reverts. While it is open Vortex writes no
 * plugins.txt: a sort, apply or deploy changes Vortex's state and the file
 * keeps the old order (IvyPanties - AE, 2026-10-16).
 */
export const PLUGINS_CHANGED_TITLE = "Plugin list changed outside Vortex";
export const PLUGINS_CHANGED_ACTION: Record<string, string> = { keep: "Keep", revert: "Revert" };

/** Verbs whose result depends on Vortex writing plugins.txt. */
const PLUGINS_TXT_WRITERS = new Set(["plugins.setEnabled", "plugins.apply", "plugins.sort", "deploy"]);

export type RawDialog = {
  id: string;
  type?: string;
  title?: string;
  text: string;
  actions: string[];
  /** The first text input's current value (the variant-name dialog pre-fills one). */
  inputDefault?: string;
};

export type DialogAnswer = { label: string; input?: Record<string, unknown> };

export function rawDialogs(api: types.IExtensionApi): RawDialog[] {
  const list = (api.getState() as { session?: { notifications?: { dialogs?: unknown[] } } }).session?.notifications
    ?.dialogs;
  return (Array.isArray(list) ? list : []).map((d) => {
    const x = d as Record<string, unknown>;
    const c = (x["content"] ?? {}) as Record<string, unknown>;
    // Vortex keeps a dialog's buttons in state as their LABELS, plain strings
    // (showDialog: `actions.map(action => action.label)`). Objects are read too.
    const actions = Array.isArray(x["actions"]) ? (x["actions"] as unknown[]) : [];
    const inputs = Array.isArray(c["input"]) ? (c["input"] as Array<{ value?: unknown }>) : [];
    return {
      id: String(x["id"]),
      type: str(x["type"]),
      title: str(x["title"]),
      text: str(c["text"]) ?? str(c["message"]) ?? str(c["bbcode"]) ?? "",
      actions: actions.map((a) => (typeof a === "string" ? a : String((a as { label?: unknown } | null)?.label ?? ""))),
      ...(inputs[0]?.value !== undefined ? { inputDefault: String(inputs[0].value) } : {}),
    };
  });
}

export type AnswerPolicy = {
  ifExisting?: string;
  /** Name for a new variant (the variant-name dialog); its own pre-filled value when absent. */
  variantName?: string;
  /** The caller sent its own installer choices: do not let the old mod's pre-fill them. */
  ownChoices?: boolean;
  /** "keep" or "revert" for the "Plugin list changed outside Vortex" question. */
  pluginsChanged?: string;
};

/** What to press for this dialog under the caller's policy, or undefined to leave it to the user. */
export function answerFor(policy: AnswerPolicy, d: RawDialog): DialogAnswer | undefined {
  if (d.title === PLUGINS_CHANGED_TITLE) {
    const label = policy.pluginsChanged === undefined ? undefined : PLUGINS_CHANGED_ACTION[policy.pluginsChanged];
    return label !== undefined && d.actions.includes(label) ? { label } : undefined;
  }
  const ifExisting = policy.ifExisting;
  if (ifExisting === undefined || ifExisting === "ask") return undefined;
  // A Vortex that renamed its buttons gets no answer rather than a wrong one.
  const press = (label: string, input?: Record<string, unknown>): DialogAnswer | undefined =>
    d.actions.includes(label) ? { label, ...(input !== undefined ? { input } : {}) } : undefined;

  if (d.text.startsWith(OLDER_VERSION_TEXT)) {
    const label = IF_EXISTING_ACTION[ifExisting];
    return label === undefined ? undefined : press(label, { remember: false });
  }
  if (d.title === REINSTALL_TITLE && d.text.includes(REINSTALL_TEXT)) {
    const variant = ifExisting === "alongside";
    return press("Continue", {
      replace: !variant,
      variant,
      remember: false,
      // Vortex copies the OLD mod's installer choices onto the new one unless told not to.
      preserveChoices: policy.ownChoices !== true,
    });
  }
  if (d.title === VARIANT_NAME_TITLE && ifExisting === "alongside") {
    const name = policy.variantName ?? d.inputDefault;
    return name === undefined || name === "" ? undefined : press("Continue", { variant: name, remember: false });
  }
  return undefined;
}

type SeenDialog = { type?: string; title?: string; text: string; answer?: string; answeredBy?: "ifExisting" | "pluginsChanged" };

/**
 * Watches the store while a command runs: records every dialog that opens
 * (one answered mid-command otherwise leaves no trace) and answers the
 * older-version dialog when the caller said how.
 */
type SeenInstaller = { moduleName?: string; steps: number; firstStep?: string };

function watchDialogs(
  api: types.IExtensionApi,
  policy: AnswerPolicy,
): { seen: SeenDialog[]; installers: SeenInstaller[]; stop: () => void } {
  const handled = new Set(rawDialogs(api).map((d) => d.id)); // already open before the command: not ours
  const seen: SeenDialog[] = [];
  // FOMOD wizards are not Vortex dialogs (they live in session.fomod), so they are watched on their own.
  const installersHandled = new Set<string>([readFomod(api.getState())?.instanceId ?? ""]);
  const installers: SeenInstaller[] = [];
  const check = (): void => {
    const wizard = readFomod(api.getState());
    if (wizard !== undefined && !installersHandled.has(wizard.instanceId)) {
      installersHandled.add(wizard.instanceId);
      installers.push({
        ...(wizard.moduleName !== undefined ? { moduleName: wizard.moduleName } : {}),
        steps: wizard.steps.length,
        ...(wizard.steps[0] !== undefined ? { firstStep: wizard.steps[0].name } : {}),
      });
    }
    for (const d of rawDialogs(api)) {
      if (handled.has(d.id)) continue;
      handled.add(d.id);
      const entry: SeenDialog = { type: d.type, title: d.title, text: d.text.slice(0, 500) };
      seen.push(entry);
      const answer = answerFor(policy, d);
      if (answer !== undefined) {
        entry.answer = answer.label + (answer.input?.["variant"] === true ? " (variant)" : answer.input?.["replace"] === true ? " (replace)" : typeof answer.input?.["variant"] === "string" ? ` (${String(answer.input["variant"])})` : "");
        entry.answeredBy = d.title === PLUGINS_CHANGED_TITLE ? "pluginsChanged" : "ifExisting";
        // Not from inside the store listener: dispatching there re-enters it.
        setTimeout(() => api.closeDialog?.(d.id, answer.label, answer.input ?? {}), 0);
      }
    }
  };
  // A Redux store; the typings trim ThunkStore to dispatch/getState.
  const unsubscribe = (api.store as unknown as { subscribe?: (fn: () => void) => () => void } | undefined)?.subscribe?.(check);
  return { seen, installers, stop: () => unsubscribe?.() };
}

function pluginsChangedDialog(api: types.IExtensionApi): RawDialog | undefined {
  return rawDialogs(api).find((d) => d.title === PLUGINS_CHANGED_TITLE);
}

function pluginsChangedError(verb: string, completed?: Record<string, unknown>): ControlError {
  return new ControlError(
    "plugins-changed-outside",
    `Vortex is asking "${PLUGINS_CHANGED_TITLE}" (Keep or Revert) and writes no plugins.txt until it is answered` +
      (completed !== undefined ? `: the ${verb} ran, but plugins.txt may still have the old order` : "") +
      `. Answer with pluginsChanged.answer (keep: Vortex takes the file's order; revert: Vortex writes its own), ` +
      `or send "pluginsChanged": "keep"|"revert" with the command.`,
    409,
    { pluginListChanged: { waiting: true, answerWith: "pluginsChanged.answer" }, ...(completed !== undefined ? { completed } : {}) },
  );
}

/**
 * Presses Keep or Revert on the plugin-list question, then reads plugins.txt
 * back against Vortex's order: after either answer the two should agree.
 */
async function answerPluginsChanged(api: types.IExtensionApi, answer: string): Promise<Record<string, unknown>> {
  const label = PLUGINS_CHANGED_ACTION[answer];
  if (label === undefined) throw new ControlError("bad-request", `"answer" must be "keep" or "revert".`);
  const d = pluginsChangedDialog(api);
  if (d === undefined) {
    throw new ControlError("no-plugins-changed-dialog", `Vortex is not asking "${PLUGINS_CHANGED_TITLE}".`, 409);
  }
  if (!d.actions.includes(label)) {
    throw new ControlError("dialog-changed", `The dialog's buttons are ${d.actions.join(", ")}; none is "${label}".`, 409);
  }
  api.closeDialog?.(d.id, label, {});
  if (!(await settle(() => rawDialogs(api).every((x) => x.id !== d.id), 5000))) {
    throw new ControlError("answer-unverified", `The "${PLUGINS_CHANGED_TITLE}" dialog is still open.`, 500);
  }
  await waitForQuietPlugins(api);
  // Order only: Creations and the game's own masters are never in plugins.txt, so an "enabled" check would misfire.
  // (Passing enabled:false without orderOnly reported every active plugin as unexpectedActive: Fallout-collection, 2026-12-12.)
  const order = [...readPluginList(api.getState())]
    .sort((a, b) => (a.loadOrder ?? 0) - (b.loadOrder ?? 0))
    .map((p) => ({ name: p.name, enabled: false }));
  const disk = await pluginsTxtOnDisk(api, activeGame(api), order, true);
  return { answer, pressed: label, pluginsTxt: disk, verified: { dialogClosed: true, pluginsTxtOrder: disk["read"] === true && disk["outOfOrder"] === 0 } };
}

// ─── restore points ────────────────────────────────────────────────────────

function readUserlist(api: types.IExtensionApi): UserlistPlugin[] {
  const ul = (api.getState() as { userlist?: { plugins?: Array<Record<string, unknown>> } }).userlist;
  const names = (v: unknown): string[] =>
    (Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? r : String((r as { name?: unknown })?.name ?? "")));
  return (ul?.plugins ?? []).map((p) => ({
    name: String(p["name"] ?? ""),
    ...(p["group"] !== undefined ? { group: String(p["group"]) } : {}),
    after: names(p["after"]),
    req: names(p["req"]),
    inc: names(p["inc"]),
  }));
}

/** The active profile as a restore point would record it. */
function readSetup(api: types.IExtensionApi, gameId: string, profileId: string): Omit<RestorePoint, "id" | "at" | "verb"> {
  const pool = modPool(api, gameId);
  const enabled = enabledMap(api, profileId);
  const mods: RestorePoint["mods"] = {};
  const modRules: RestorePoint["modRules"] = {};
  for (const [id, m] of Object.entries(pool)) {
    mods[id] = { enabled: enabled[id]?.enabled === true, name: modName(m), ...(m.archiveId !== undefined ? { archiveId: m.archiveId } : {}) };
    if (Array.isArray(m.rules) && m.rules.length > 0) modRules[id] = m.rules;
  }
  const plugins = [...readPluginList(api.getState())]
    .sort((a, b) => (a.loadOrder ?? 0) - (b.loadOrder ?? 0))
    .map((p) => ({ name: p.name, enabled: p.enabled }));
  return { gameId, profileId, mods, modRules, plugins, userlist: readUserlist(api) };
}

let pointSeq = 0;

/** Best effort: a restore point that cannot be written never stops the command. */
function takeRestorePoint(api: types.IExtensionApi, verb: string): string | undefined {
  try {
    const gameId = activeGame(api);
    const profileId = activeProfileId(api);
    if (profileId === undefined) return undefined;
    const id = `rp-${Date.now().toString(36)}-${(++pointSeq).toString(36)}`;
    saveRestorePoint({ id, at: new Date().toISOString(), verb, ...readSetup(api, gameId, profileId) });
    return id;
  } catch {
    return undefined;
  }
}

/** A dry run asked of a verb that has none is refused before anything runs. See Verb.dryRun. */
export function refuseUnsupportedDryRun(name: string, verb: Pick<Verb, "mutates" | "dryRun">, body: VerbBody): void {
  const asked = body["dryRun"];
  if (asked === undefined || asked === false || !verb.mutates || verb.dryRun === true) return;
  throw new ControlError(
    "bad-request",
    `${name} has no dry run, so nothing was changed. Send it without "dryRun" to really run it.`,
  );
}

/**
 * Runs a verb and attaches what Vortex said while it ran: new notifications
 * (an "error" one means something failed that no callback reported), every
 * dialog that opened (and how it was answered), and any dialog still open,
 * which is how an agent learns a FOMOD installer is waiting for the user.
 */
export async function runVerb(api: types.IExtensionApi, name: string, body: VerbBody): Promise<Record<string, unknown>> {
  const verb = VERBS[name];
  if (verb === undefined) throw new ControlError("no-such-verb", `Unknown verb ${name}.`, 404);
  refuseUnsupportedDryRun(name, verb, body);
  const ifExisting = body["ifExisting"] === undefined ? undefined : String(body["ifExisting"]);
  if (ifExisting !== undefined && ifExisting !== "ask" && IF_EXISTING_ACTION[ifExisting] === undefined) {
    throw new ControlError("bad-request", `"ifExisting" must be "alongside", "replace" or "ask".`);
  }
  const pluginsChanged = body["pluginsChanged"] === undefined ? undefined : String(body["pluginsChanged"]);
  if (pluginsChanged !== undefined && PLUGINS_CHANGED_ACTION[pluginsChanged] === undefined) {
    throw new ControlError("bad-request", `"pluginsChanged" must be "keep" or "revert".`);
  }
  const before = new Set(notices(api).map((n) => n.id));
  /*
   * An install with "replace" never lets Vortex replace: Vortex removes the
   * old mod before its installer runs (safeReplace.ts). Its questions are
   * answered "alongside", under a throwaway variant name, and the install verb
   * moves the new mod onto the old one's id once it is installed.
   */
  const replaceLabel = name === "install" && ifExisting === "replace" && body["dryRun"] !== true ? `eh-replace-${Date.now().toString(36)}` : undefined;
  if (replaceLabel !== undefined) body = { ...body, [REPLACE_LABEL]: replaceLabel };
  const policy: AnswerPolicy = {
    ...(ifExisting !== undefined ? { ifExisting: replaceLabel !== undefined ? "alongside" : ifExisting } : {}),
    ...(replaceLabel !== undefined ? { variantName: replaceLabel } : str(body["variantName"]) !== undefined ? { variantName: str(body["variantName"])! } : {}),
    ownChoices: body["choices"] !== undefined,
    ...(pluginsChanged !== undefined ? { pluginsChanged } : {}),
  };
  const watch = verb.mutates ? watchDialogs(api, policy) : undefined;
  const activity = (): Record<string, unknown> => ({
    notifications: notices(api)
      .filter((n) => !before.has(n.id) && n.type !== "activity")
      .map(({ type, title, message }) => ({ type, title, message })),
    dialogsSeen: watch?.seen ?? [],
    installersSeen: watch?.installers ?? [],
    openDialogs: openDialogs(api).map(({ type, title, text }) => ({ type, title, text })),
    ...(readFomod(api.getState()) !== undefined ? { openInstaller: fomodSummary(readFomod(api.getState())) } : {}),
    ...(externalChanges(api) !== undefined ? { externalChanges: externalChanges(api) } : {}),
    ...(pluginsChangedDialog(api) !== undefined ? { pluginListChanged: { waiting: true, answerWith: "pluginsChanged.answer" } } : {}),
  });
  const writesPluginsTxt = PLUGINS_TXT_WRITERS.has(name);
  // A Vortex that never activated the profile writes no plugins.txt, and a deploy there switched 2124 plugins off (halfStartGuard.ts).
  const half = vortexHalfStarted();
  if (half !== undefined && (writesPluginsTxt || name === "loadOrder.reapply") && body["dryRun"] !== true) {
    throw new ControlError(
      "vortex-half-started",
      `Vortex started without loading the ${half.gameId} profile's plugins (started with --game or --profile for the active game?), ` +
        `so it writes no plugins.txt and a deploy can switch every plugin off. Close Vortex and start it with no arguments, then retry.`,
      409,
      { since: half.since },
    );
  }
  const restorePoint = verb.restorePoint === true && body["dryRun"] !== true ? takeRestorePoint(api, name) : undefined;
  try {
    // Already asking before the command: answer it first when told how, else say so instead of a write that cannot land.
    let answeredFirst: Record<string, unknown> | undefined;
    if (writesPluginsTxt && pluginsChangedDialog(api) !== undefined) {
      if (pluginsChanged === undefined) throw pluginsChangedError(name);
      answeredFirst = await answerPluginsChanged(api, pluginsChanged);
    }
    const result = await verb.run(api, body);
    const withPoint = {
      ...result,
      ...(restorePoint !== undefined ? { restorePoint } : {}),
      ...(answeredFirst !== undefined ? { pluginsChangedAnswered: answeredFirst } : {}),
    };
    // Asked during the command and left unanswered: Vortex held back plugins.txt, so this is not a success.
    if (writesPluginsTxt && pluginsChangedDialog(api) !== undefined) throw pluginsChangedError(name, withPoint);
    return verb.mutates ? { ...withPoint, vortex: activity() } : withPoint;
  } catch (err) {
    if (err instanceof ControlError) {
      throw new ControlError(err.code, err.message, err.status, { ...(err.details ?? {}), vortex: activity() });
    }
    throw new ControlError("vortex-error", String((err as Error)?.message ?? err), 500, { vortex: activity() });
  } finally {
    watch?.stop();
    if (verb.mutates) lastMutationEndedAt = Date.now();
  }
}

/** Polls `test` until it holds or `ms` pass (a tenth of that under the test settle window). */
async function settle(test: () => boolean, ms = 3000): Promise<boolean> {
  const limit = Math.min(ms, Math.max(PLUGIN_SETTLE_MS * 4, 200));
  for (let waited = 0; waited <= limit; waited += 50) {
    if (test()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return test();
}

// ─── the actions, each verified ────────────────────────────────────────────

async function purge(api: types.IExtensionApi, gameId: string): Promise<number> {
  if (getActiveGameId(api.getState()) !== gameId) {
    throw new ControlError("game-changed", "Vortex switched games before the purge; nothing was purged.", 409);
  }
  await unlessExternalChanges(api, "purge", gameId, purgeGameDeployment(api, { timeoutMs: budget(api) }));
  const left = await deployedFileCount(api, gameId);
  if (left === undefined) {
    throw new ControlError("purge-unverified", "Vortex reported the purge done, but the deployment manifests could not be read.", 500);
  }
  if (left > 0) {
    throw new ControlError("purge-incomplete", `Vortex reported the purge done, but ${left} files are still deployed.`, 500, {
      deployedFilesAfter: left,
    });
  }
  return left;
}

/** How long Vortex's needToDeploy flag may lag the deploy callback before it counts. */
export let DEPLOY_FLAG_SETTLE_MS = 20000;
/** Tests shorten the settle windows. */
export function setSettleWindowsForTests(ms: number): void {
  DEPLOY_FLAG_SETTLE_MS = ms;
  PLUGIN_SETTLE_MS = ms;
  PLUGIN_QUIET_MS = ms;
}
/** How long plugin state must stay unchanged before an order is judged (autosort lands after a change). */
export let PLUGIN_QUIET_MS = 3000;
/** How long Vortex may take to reflect plugin changes in its state. */
export let PLUGIN_SETTLE_MS = 5000;
/** The longest a profile switch waits for a running LOOT sort (one measured 7 s on 1,700 plugins). */
const PLUGIN_SORT_CAP_MS = 120000;

/** A profile's own plugins.txt copy (what Vortex syncs into the game on a switch), or undefined. */
async function readProfilePluginsTxt(gameId: string, profileId: string): Promise<PluginWant[] | undefined> {
  const { parsePluginsTxt } = await import("../comparePlugins");
  try {
    // latin1: see parsePluginsTxt.
    const text = await fs.promises.readFile(path.join(getVortexUserDataPath(), gameId, "profiles", profileId, "plugins.txt"), "latin1");
    return parsePluginsTxt(text).map((p) => ({ name: p.name, enabled: p.enabled }));
  } catch {
    return undefined;
  }
}

async function deploy(api: types.IExtensionApi, gameId: string): Promise<Record<string, unknown>> {
  const profileId = activeProfileId(api);
  if (profileId === undefined) throw new ControlError("no-profile", "Vortex has no active profile.", 409);
  guardNotDeploying(api, "another deploy");
  const pluginsBefore = snapshotStarfieldPluginsTxt(gameId);
  try {
    await unlessExternalChanges(api, "deploy", gameId, deployAndWait(api, profileId));
  } catch (err) {
    // The wait ended; Vortex's deploy did not. Say so, or the next verb is
    // sent into a deployment nobody knows is still running.
    if (deploymentInProgress(api.getState()) && /did not complete within/.test(String((err as Error)?.message ?? err))) {
      const progress = deployProgress(api);
      throw new ControlError(
        "deploy-still-running",
        `${String((err as Error).message)} Vortex is still deploying${describeProgress(progress)}; it was not stopped. ` +
          `Wait for it to end before deploying, removing or purging.`,
        504,
        progress !== undefined ? { progress } : {},
      );
    }
    throw err;
  }
  const verified = await verifyDeploy(api, gameId, profileId);
  const sf = await checkStarfieldPluginsTxt(api, gameId, profileId, gamePathOf(api, gameId), pluginsBefore);
  if (sf === undefined) return verified;
  const still = sf.repaired?.problemsAfter;
  if (still !== undefined && hasProblems(still)) {
    throw new ControlError(
      "plugins-txt-damaged",
      `Deployed, but Starfield's plugins.txt is still damaged after one repair through Vortex's load order ` +
        `(missing ${still.missing.length}, glued ${still.glued.length}, repeated ${still.duplicates.length}).`,
      500,
      { ...verified, pluginsTxt: sf },
    );
  }
  return { ...verified, pluginsTxt: sf };
}

/**
 * Answers the External Changes dialog, then waits for the deploy or purge
 * behind it and verifies it. The externalChanges.answer verb, and a deploy
 * given `volatile`, both end here.
 */
async function answerExternalChanges(api: types.IExtensionApi, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const changes = readChanges(api.getState());
  if (changes.length === 0) {
    throw new ControlError("no-external-changes", "Vortex is not showing its External Changes dialog.", 409);
  }
  const shown = externalChanges(api);
  const run = pausedRun;
  if (body["cancel"] === true) {
    if (!clickDialogButton("cancel")) {
      throw new ControlError("dialog-not-shown", "The External Changes dialog is not on screen to cancel.", 409, { externalChanges: shown });
    }
    const closed = await settle(() => readChanges(api.getState()).length === 0, 10000);
    if (!closed) throw new ControlError("cancel-unverified", "The External Changes dialog is still open.", 500);
    pausedRun = undefined;
    return { cancelled: true, [run?.kind ?? "deploy"]: "cancelled by Vortex", verified: { dialogClosed: true } };
  }
  const idOf = modIdBySource(api);
  /**
   * ─── NO ANSWER IS NOT AN ANSWER ───────────────────────────────────────
   * Skyrim-collection, 2026-11-23: `{"answer":"revert"}` (pluginsChanged.answer's
   * shape) named none of all/mods/files, so the plan was empty, Confirm took
   * Vortex's default ("newer") for every file, and the verb said it answered 5.
   * The game-folder copies won and overwrote staging. `answer` is now read as
   * `all`, and a body that answers nothing is refused before Confirm.
   */
  const all = str(body["all"]) ?? str(body["answer"]);
  if (all === undefined && !isRecord(body["mods"]) && !isRecord(body["files"])) {
    throw new ControlError(
      "bad-request",
      `No answer given. Send "all" (or "answer"): "revert"|"save"|"newer", and/or "mods"/"files" maps. Nothing was confirmed.`,
      400,
      { externalChanges: shown },
    );
  }
  const plan = planAnswer(
    changes,
    {
      ...(all !== undefined ? { all } : {}),
      ...(isRecord(body["mods"]) ? { mods: body["mods"] as Record<string, string> } : {}),
      ...(isRecord(body["files"]) ? { files: body["files"] as Record<string, string> } : {}),
    },
    idOf,
  );
  if (plan.problems.length > 0) {
    throw new ControlError("bad-answer", plan.problems.join(" "), 400, { externalChanges: shown });
  }
  for (const a of plan.actions) dispatchRaw(api, "SET_EXTERNAL_CHANGE_ACTION", { filePaths: a.filePaths, action: a.action });
  const want = new Map(plan.actions.flatMap((a) => a.filePaths.map((f) => [f, a.action] as const)));
  const applied = await settle(() =>
    readChanges(api.getState()).every((c) => !want.has(c.filePath) || c.action === want.get(c.filePath)),
  );
  if (!applied) {
    throw new ControlError("answer-unverified", "Vortex did not take the answers.", 500, { externalChanges: externalChanges(api) });
  }
  // Files no answer reached keep Vortex's default; say which, so "answered 5" cannot hide it.
  const unanswered = new Set(plan.unanswered);
  const keptDefault = readChanges(api.getState())
    .filter((c) => unanswered.has(c.filePath))
    .map((c) => ({ path: c.filePath, mod: c.source, action: c.action }));
  const deletions = readChanges(api.getState()).filter((c) => c.action === "delete").length;
  if (!clickDialogButton("confirm")) {
    throw new ControlError("dialog-not-shown", "The External Changes dialog is not on screen to confirm.", 409, {
      externalChanges: externalChanges(api),
    });
  }
  // More than one deletion: Vortex asks "Confirm deletion" [Back, Continue]. Deleting was the answer given.
  if (deletions > 1) {
    const asked = await settle(() => openDialogs(api).some((d) => d.title === "Confirm deletion"), 5000);
    const d = openDialogs(api).find((x) => x.title === "Confirm deletion");
    if (asked && d !== undefined) api.closeDialog?.(d.id, "Continue", {});
  }
  const closed = await settle(() => readChanges(api.getState()).length === 0, 15000);
  if (!closed) {
    throw new ControlError("confirm-unverified", "The External Changes dialog is still open after Confirm.", 500, {
      externalChanges: externalChanges(api),
    });
  }
  pausedRun = undefined;
  const answered = {
    answered: changes.length - keptDefault.length,
    applied: plan.actions,
    ...(keptDefault.length > 0 ? { keptVortexDefault: keptDefault } : {}),
  };
  if (run === undefined) {
    // Opened by a deploy the channel did not start (the user's, or an install's): it carries on by itself.
    return { ...answered, note: "Vortex carries on with the deploy it was running.", verified: { dialogClosed: true } };
  }
  // The run may have given up while it waited (its own time budget); the read-back below decides.
  await Promise.race([run.done.catch(() => undefined), new Promise((r) => setTimeout(r, budget(api)))]);
  const profileId = activeProfileId(api);
  if (run.kind === "purge") {
    const left = await deployedFileCount(api, run.gameId);
    if (left !== 0) {
      throw new ControlError("purge-incomplete", `After the answer, ${String(left)} files are still deployed.`, 500, {
        deployedFilesAfter: left,
      });
    }
    return { ...answered, purge: "finished", verified: { dialogClosed: true, deployedFilesAfter: 0 } };
  }
  if (profileId === undefined) throw new ControlError("no-profile", "Vortex has no active profile.", 409);
  const deployed = await verifyDeploy(api, run.gameId, profileId);
  return { ...answered, deploy: "finished", ...deployed, verified: { dialogClosed: true, ...(deployed["verified"] as object) } };
}

/** Reads the deploy back: files in the manifests, and Vortex no longer asking for one. */
async function verifyDeploy(api: types.IExtensionApi, gameId: string, profileId: string): Promise<Record<string, unknown>> {
  const files = await deployedFileCount(api, gameId);
  // Vortex clears its "needs deploying" flag a few seconds AFTER the deploy
  // callback (measured live: failed at the callback, false 6 s later), so
  // the flag is given time to settle before it counts against the deploy.
  let stillNeeded = needToDeploy(api, gameId);
  for (let waited = 0; stillNeeded && waited < DEPLOY_FLAG_SETTLE_MS; waited += 250) {
    await new Promise((r) => setTimeout(r, 250));
    stillNeeded = needToDeploy(api, gameId);
  }
  if (files === undefined || stillNeeded) {
    throw new ControlError(
      "deploy-unverified",
      files === undefined
        ? "Vortex reported the deploy done, but the deployment manifests could not be read."
        : "Vortex reported the deploy done, but still says the game needs deploying.",
      500,
      { deployedFiles: files, deploymentNeeded: stillNeeded },
    );
  }
  return { profileId, deployedFiles: files, verified: { deploymentNeeded: false, deployedFiles: files } };
}

async function identifyStore(gamePath: string): Promise<string | undefined> {
  try {
    const helper = (util as unknown as { GameStoreHelper?: { identifyStore?: (p: string) => Promise<string> } })
      .GameStoreHelper;
    return str(await helper?.identifyStore?.(gamePath));
  } catch {
    return undefined;
  }
}

/** Repoints the active game. The caller has already purged; this re-checks it anyway. */
async function setGamePath(
  api: types.IExtensionApi,
  gameId: string,
  body: VerbBody,
): Promise<Record<string, unknown>> {
  const newPath = path.resolve(need(body, "path"));
  const game = util.getGame(gameId) as { requiredFiles?: string[]; executable?: (p?: string) => string } | undefined;
  const required = game?.requiredFiles ?? [];
  const exists = fs.existsSync(newPath) && fs.statSync(newPath).isDirectory();
  const missing = exists ? required.filter((f) => !fs.existsSync(path.join(newPath, f))) : [];
  const before = readDiscovery(api.getState(), gameId);
  enforce(
    guardSetGamePath({
      deployedFiles: await deployedFileCount(api, gameId),
      newPath,
      newPathExists: exists,
      missingRequiredFiles: missing,
      currentPath: before.path,
    }),
  );
  // The store is the caller's to state when it knows better (a standalone exe
  // detects as nothing, or as the wrong store); otherwise Vortex's own detection.
  const store = str(body["store"]) ?? (await identifyStore(newPath));
  // Same rule as Vortex's own browseGameLocation: record the executable only
  // when this folder's differs from the game's default.
  let executable: string | undefined;
  try {
    const exe = game?.executable?.(newPath);
    executable = exe !== undefined && exe !== game?.executable?.() ? exe : undefined;
  } catch {
    executable = undefined;
  }
  api.store?.dispatch(actions.setGamePath(gameId, newPath, store as string, executable as string));
  const after = readDiscovery(api.getState(), gameId);
  if (after.path === undefined || path.resolve(after.path) !== newPath) {
    throw new ControlError("set-path-failed", `Vortex still reports ${after.path ?? "no path"} for ${gameId}.`, 500);
  }
  return {
    gameId,
    previousPath: before.path,
    previousStore: before.store,
    path: after.path,
    store: after.store,
    verified: { path: after.path, store: after.store },
  };
}

/**
 * Installs a download a second time as a SEPARATE mod: the archive is copied
 * under a new name and registered as a new download, so Vortex sees neither
 * the same archive (the replace/variant dialog) nor the same install name.
 * EH's own installAlongside technique; the original mod is untouched in
 * every profile.
 */
async function installFromCopy(
  api: types.IExtensionApi,
  gameId: string,
  archiveId: string,
  label: string,
  choices: VortexInstallerChoices | undefined,
  unattended: boolean,
): Promise<{ vortexModId: string }> {
  const state = api.getState() as unknown as {
    persistent?: { downloads?: { files?: Record<string, { localPath?: string }> } };
  };
  const localPath = state.persistent?.downloads?.files?.[archiveId]?.localPath;
  const folder = (selectors as unknown as { downloadPathForGame?: (s: unknown, g: string) => string }).downloadPathForGame?.(
    api.getState(),
    gameId,
  );
  if (localPath === undefined || folder === undefined) {
    throw new ControlError("no-such-download", `No local file for download ${archiveId}.`, 404);
  }
  const source = path.join(folder, localPath);
  if (!fs.existsSync(source)) throw new ControlError("no-such-download", `The download's file is missing: ${source}.`, 404);
  const safeLabel = label.replace(/[<>:"/\\|?*]/g, "_").slice(0, 40);
  const ext = path.extname(source);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eh-control-copy-"));
  try {
    const staged = path.join(tempDir, `${path.basename(source, ext)} (${safeLabel})${ext}`);
    fs.copyFileSync(source, staged);
    const adopted = await adoptLocalArchive(api, { gameId, archivePath: staged });
    return await installFromExistingDownload(api, {
      gameId,
      archiveId: adopted.archiveId,
      ...(choices !== undefined ? { choices } : {}),
      unattended,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Downloads a Nexus file WITHOUT installing it and returns its download id.
 * The same call downloadNexusArchiveOnly makes (`nexusDownload` with
 * allowInstall=false), which returns the file PATH; the silent-replace check
 * needs the id.
 */
async function nexusDownloadOnly(api: types.IExtensionApi, gameId: string, modId: number, fileId: number): Promise<string | undefined> {
  const dl = (api as unknown as { ext?: { nexusDownload?: (...a: unknown[]) => Promise<unknown> } }).ext?.nexusDownload;
  if (typeof dl !== "function") return undefined;
  const id = await dl(gameId, modId, fileId, undefined, false);
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Mods an install of this download would collide with: installed from the same
 * archive, or already holding the install name Vortex derives from its file
 * name (the archive name without extension, the usual case). Either one sends
 * Vortex down queryUserReplace.
 */
function existingFor(api: types.IExtensionApi, gameId: string, archiveId: string): string[] {
  const dl = (api.getState() as unknown as { persistent?: { downloads?: { files?: Record<string, { localPath?: string }> } } })
    .persistent?.downloads?.files?.[archiveId];
  const base = dl?.localPath !== undefined ? path.basename(dl.localPath, path.extname(dl.localPath)).toLowerCase() : undefined;
  return Object.values(modPool(api, gameId))
    .filter((m) => m.state === "installed" && (m.archiveId === archiveId || (base !== undefined && m.id.toLowerCase() === base)))
    .map((m) => m.id);
}

/** Puts every profile's on/off back to `before`, except for `skip`; a mod switched on since then goes off. */
function restoreEnabled(api: types.IExtensionApi, gameId: string, before: EnabledByProfile, skip: readonly string[] = []): string[] {
  const restored: string[] = [];
  const now = readEnabled(api, gameId);
  for (const [profileId, was] of Object.entries(before)) {
    const is = now[profileId] ?? {};
    for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (skip.includes(id) || (was[id] === true) === (is[id] === true)) continue;
      api.store?.dispatch(actions.setModEnabled(profileId, id, was[id] === true));
      restored.push(id);
    }
  }
  return [...new Set(restored)];
}

/**
 * `"ifExisting": "replace"` (safeReplace.ts): install the file as a mod of its
 * own, and only then remove the target and move the new mod onto its id.
 * Anything that fails before the target is removed leaves it untouched.
 */
async function installReplacing(
  api: types.IExtensionApi,
  a: {
    gameId: string;
    body: VerbBody;
    choices: VortexInstallerChoices | undefined;
    unattended: boolean;
    picks: FomodPick[] | undefined;
    label: string;
    replaceModId: string | undefined;
  },
): Promise<Record<string, unknown>> {
  const { gameId, body, choices, unattended, picks, label } = a;
  const archiveId = await downloadFor(api, gameId, body);
  const dl = (api.getState() as unknown as {
    persistent?: { downloads?: { files?: Record<string, { localPath?: string; modInfo?: { nexus?: { ids?: { modId?: unknown } } } }> } };
  }).persistent?.downloads?.files?.[archiveId];
  const nexus = body["nexus"] as { modId?: unknown } | undefined;
  const pageId = typeof nexus?.modId === "number" ? nexus.modId : Number(dl?.modInfo?.nexus?.ids?.modId);
  const pool = modPool(api, gameId);
  const target = pickReplaceTarget({
    pool,
    archiveId,
    ...(dl?.localPath !== undefined ? { archiveBase: path.basename(dl.localPath, path.extname(dl.localPath)).toLowerCase() } : {}),
    ...(Number.isFinite(pageId) && pageId > 0 ? { nexusModId: pageId } : {}),
    ...(a.replaceModId !== undefined ? { replaceModId: a.replaceModId } : {}),
  });
  if (target.kind === "missing") {
    throw new ControlError("no-such-mod", `"replaceModId" ${target.id} is not an installed ${gameId} mod. Nothing was installed.`, 404, { archiveId });
  }
  const activeBefore = activeProfileId(api);
  if (target.kind === "unclear") {
    const on = enabledMap(api, activeBefore);
    throw new ControlError(
      "replace-target-unclear",
      `Several installed mods could be the one to replace: ${target.candidates
        .map((c) => `${c.id} (${c.why})`)
        .join(", ")}. Nothing was installed. Re-send with "replaceModId" naming the one to replace.`,
      409,
      {
        archiveId,
        candidates: target.candidates.map((c) => ({ ...modSummary(pool[c.id]!, on[c.id]?.enabled === true), why: c.why })),
      },
    );
  }
  const mustLook = choices === undefined && picks === undefined && !unattended && body["interactive"] !== true;
  if (mustLook) {
    const looked = await readInstaller(api, archivePathFor(api, gameId, archiveId), body["checkMasters"] === true);
    if (asksQuestions(looked.description)) {
      throw new ControlError(
        "needs-choices",
        `This mod has a FOMOD installer and nothing says how to answer it. Re-send with "archiveId": "${archiveId}" and ` +
          `"picks", or "choices" + "unattended", or "interactive": true. Nothing was installed or replaced.`,
        409,
        { archiveId, installer: publicDescription(looked.description), mastersChecked: looked.mastersChecked },
      );
    }
  }
  if (picks !== undefined) {
    const bad = await notUsableFor(api, gameId, archiveId, picks);
    if (bad.length > 0) {
      throw new ControlError(
        "pick-not-usable",
        `Nothing was installed or replaced: ${bad.map((b) => `"${b.option}" in "${b.group}" is NotUsable on this setup`).join("; ")}.`,
        409,
        { archiveId, notUsable: bad },
      );
    }
  }
  const old = target.kind === "target" ? pool[target.id]! : undefined;
  const why = target.kind === "target" ? target.why : undefined;
  if (old !== undefined) {
    await askOwner(api, {
      action: "replace an installed mod in every profile",
      kind: "replace-install",
      lines: [`Replace: ${modName(old)} (${old.id})`, `With download ${archiveId}`],
      consequence: "The version installed now is replaced everywhere, not only in the active profile.",
    });
  }
  const before = readEnabled(api, gameId);
  // Unattended, an archive Vortex already knows is a silent replace (queryUserReplace's dependency branch): install a copy instead.
  const viaCopy = unattended && existingFor(api, gameId, archiveId).length > 0;
  let freshId: string;
  let answered: Record<string, unknown> | undefined;
  try {
    const r = await withPicks(api, picks, () =>
      viaCopy
        ? installFromCopy(api, gameId, archiveId, label, choices, unattended)
        : installFromExistingDownload(api, { gameId, archiveId, ...(choices !== undefined ? { choices } : {}), unattended }),
    );
    freshId = r.result.vortexModId;
    answered = r.answered;
    const m = modPool(api, gameId)[freshId];
    if (m === undefined || m.state !== "installed") {
      throw new ControlError("install-unverified", `Vortex finished the install, but mod ${freshId} is ${m === undefined ? "not in the pool" : `in state "${String(m.state)}"`}.`, 500, {
        vortexModId: freshId,
      });
    }
    if (old !== undefined && (freshId === old.id || modPool(api, gameId)[old.id]?.state !== "installed")) {
      throw new ControlError("replaced-by-vortex", `Vortex replaced ${old.id} itself instead of installing alongside it.`, 500, { vortexModId: freshId });
    }
  } catch (err) {
    const restoredEnabled = restoreEnabled(api, gameId, before);
    ehLog("warn", "control.install.replace-failed", { target: old?.id, restoredEnabled, error: err instanceof Error ? err.message : String(err) });
    const note = old !== undefined && modPool(api, gameId)[old.id]?.state === "installed" ? ` ${old.id} was not touched.` : "";
    if (err instanceof ControlError) {
      throw new ControlError(err.code, `${err.message}${note}`, err.status, { ...err.details, ...(restoredEnabled.length > 0 ? { restoredEnabled } : {}) });
    }
    throw new ControlError("install-failed", `${String((err as Error)?.message ?? err)}.${note}`, 500, restoredEnabled.length > 0 ? { restoredEnabled } : {});
  }

  const enableArg = body["enable"] === undefined ? undefined : body["enable"] !== false;
  if (old === undefined) {
    // Nothing installed was this mod: a plain install, and whatever Vortex switched off goes back on.
    const restoredEnabled = restoreEnabled(api, gameId, before, [freshId]);
    const profileId = activeProfileId(api);
    if (profileId !== undefined) api.store?.dispatch(actions.setModEnabled(profileId, freshId, enableArg !== false));
    const m = modPool(api, gameId)[freshId]!;
    return {
      gameId,
      vortexModId: freshId,
      name: modName(m),
      version: str(m.attributes?.["version"]),
      replaced: null,
      enabled: enabledMap(api, profileId)[freshId]?.enabled === true,
      deployNeeded: true,
      ...(restoredEnabled.length > 0 ? { restoredEnabled } : {}),
      ...(picks !== undefined ? { installer: answered ?? { note: "no FOMOD wizard opened; the picks were not needed" } } : {}),
      verified: { inPool: true, state: m.state },
    };
  }

  const fresh = JSON.parse(JSON.stringify(modPool(api, gameId)[freshId])) as PoolMod;
  const was = JSON.parse(JSON.stringify(old)) as PoolMod;
  try {
    await uninstallMods(api, { gameId, modIds: [was.id] });
    if (modPool(api, gameId)[was.id] !== undefined) throw new Error(`${was.id} is still in Vortex's mod list`);
  } catch (err) {
    restoreEnabled(api, gameId, before, [freshId]);
    for (const profileId of Object.keys(before)) api.store?.dispatch(actions.setModEnabled(profileId, freshId, false));
    throw new ControlError(
      "replace-incomplete",
      `The new file installed as ${freshId}, but Vortex could not remove ${was.id}: ${String((err as Error)?.message ?? err)}. ` +
        `${was.id} stays as it was in every profile and ${freshId} is switched off.`,
      500,
      { installedAs: freshId, target: was.id },
    );
  }
  // The new files move into the old mod's folder name, now free, as Vortex's own replace leaves them.
  let installationPath = fresh.installationPath ?? freshId;
  const root = installRootFor(api.getState(), gameId);
  if (root !== undefined && was.installationPath !== undefined && was.installationPath !== installationPath) {
    const to = path.join(root, was.installationPath);
    if (!fs.existsSync(to)) {
      try {
        fs.renameSync(path.join(root, installationPath), to);
        installationPath = was.installationPath;
      } catch (err) {
        ehLog("warn", "control.install.replace-folder-kept", { freshId, folder: installationPath, error: String((err as Error)?.message ?? err) });
      }
    }
  }
  const copyArchive = viaCopy && fresh.archiveId !== archiveId ? fresh.archiveId : undefined;
  const entry = mergeReplacement(was, fresh, { installationPath, archiveId, ...(viaCopy ? { label } : {}) });
  api.store?.dispatch(actions.addMod(gameId, entry as unknown as types.IMod));
  api.store?.dispatch(actions.removeMod(gameId, freshId));
  const forget = (actions as unknown as { forgetMod?: (p: string, m: string) => unknown }).forgetMod;
  const after = readEnabled(api, gameId);
  for (const profileId of Object.keys(after)) {
    if (typeof forget === "function" && freshId in after[profileId]!) api.store?.dispatch(forget(profileId, freshId) as never);
  }
  const activeNow = activeProfileId(api);
  for (const w of enabledAfterReplace({
    before,
    after,
    targetId: was.id,
    freshId,
    ...(activeNow !== undefined ? { activeProfileId: activeNow } : {}),
    ...(enableArg !== undefined ? { enable: enableArg } : {}),
  })) {
    api.store?.dispatch(actions.setModEnabled(w.profileId, w.modId, w.enabled));
  }
  if (copyArchive !== undefined) {
    // The copy was only there to keep Vortex from matching the archive; the mod points at the original.
    await new Promise<void>((resolve) =>
      api.events.emit("remove-download", copyArchive, () => resolve(), { silent: true, confirmed: true }),
    ).catch(() => undefined);
  }
  const m = modPool(api, gameId)[was.id];
  if (m === undefined || m.state !== "installed" || modPool(api, gameId)[freshId] !== undefined) {
    throw new ControlError("replace-unverified", `The swap onto ${was.id} did not read back: ${m === undefined ? "it is not in the pool" : `state "${String(m.state)}"`}.`, 500, {
      target: was.id,
      installedAs: freshId,
    });
  }
  ehLog("info", "control.install.replaced", { target: was.id, why, freshId, folder: installationPath, viaCopy });
  return {
    gameId,
    vortexModId: was.id,
    name: modName(m),
    version: str(m.attributes?.["version"]),
    replaced: { id: was.id, why, previousVersion: str(was.attributes?.["version"]) ?? null, installedAs: freshId, folder: installationPath },
    enabled: enabledMap(api, activeNow)[was.id]?.enabled === true,
    deployNeeded: true,
    ...(picks !== undefined ? { installer: answered ?? { note: "no FOMOD wizard opened; the picks were not needed" } } : {}),
    verified: { inPool: true, state: m.state, sameId: true, freshGone: true },
  };
}

function modSummary(m: ModRecord, enabled: boolean, owner?: string): Record<string, unknown> {
  const a = m.attributes ?? {};
  return {
    id: m.id,
    name: modName(m),
    version: str(a["version"]),
    enabled,
    state: m.state,
    type: m.type || undefined,
    nexus: a["modId"] !== undefined ? { modId: a["modId"], fileId: a["fileId"] } : undefined,
    source: str(a["source"]),
    archiveId: m.archiveId,
    ...(owner !== undefined ? { owner } : {}),
  };
}

function enabledMap(api: types.IExtensionApi, profileId: string | undefined): Record<string, { enabled?: boolean }> {
  return profileId !== undefined ? (profiles(api)[profileId]?.modState ?? {}) : {};
}

function downloadsFor(api: types.IExtensionApi, gameId: string): Array<Record<string, unknown>> {
  const files =
    (api.getState() as unknown as { persistent?: { downloads?: { files?: Record<string, Record<string, unknown>> } } })
      .persistent?.downloads?.files ?? {};
  return Object.entries(files)
    .filter(([, d]) => ((d["game"] as string[] | undefined) ?? []).includes(gameId))
    .map(([id, d]) => ({
      id,
      fileName: d["localPath"],
      state: d["state"],
      size: d["size"],
      nexus: (d["modInfo"] as { nexus?: { ids?: unknown } } | undefined)?.nexus?.ids,
    }));
}

// ─── rules and conflicts (mirrors Vortex's mod-dependency-manager) ─────────

type ModRule = { type?: string; reference?: Record<string, unknown> };

/** Rule types that settle a file conflict, per mod-dependency-manager's own check. */
const ORDER_RULES = ["before", "after", "conflicts"];
const RULE_TYPES = ["before", "after", "conflicts", "requires", "recommends"];

/** Does this rule's reference point at `mod`? Vortex's own matcher when present, else the id. */
function refersTo(mod: ModRecord, reference: Record<string, unknown> | undefined): boolean {
  if (reference === undefined) return false;
  const test = (util as unknown as { testModReference?: (m: unknown, r: unknown) => boolean }).testModReference;
  if (typeof test === "function") {
    try {
      return test(mod, reference) === true;
    } catch {
      // Fall through to the id: a matcher that throws must not read as "no rule".
    }
  }
  return reference["id"] === mod.id;
}

/** Does a rule's reference carry this exact id, idHint or archiveId? */
const namesReference = (reference: Record<string, unknown> | undefined, name: string): boolean =>
  reference !== undefined && (reference["id"] === name || reference["idHint"] === name || reference["archiveId"] === name);

/**
 * mods.rule remove for a reference no mod in the pool answers to. Removes the
 * source's rules naming it that resolve to NO mod; a match that still resolves
 * to a live mod is refused with that mod's id, so nothing live is cut by a
 * loose name. Read back before it answers.
 */
function removeStaleRules(
  api: types.IExtensionApi,
  gameId: string,
  source: string,
  reference: string,
  type: string | undefined,
): Record<string, unknown> {
  const pool = modPool(api, gameId);
  const matches = ((pool[source]!.rules ?? []) as ModRule[]).filter(
    (r) => namesReference(r.reference, reference) && (type === undefined || r.type === type),
  );
  if (matches.length === 0) {
    throw new ControlError(
      "unknown-mods",
      `Not in this game's mod pool, and no rule on ${source} names it (nothing was changed): ${reference}.`,
    );
  }
  const live = matches
    .map((r) => Object.values(pool).find((m) => refersTo(m, r.reference)))
    .filter((m): m is ModRecord => m !== undefined);
  if (live.length > 0) {
    throw new ControlError(
      "bad-request",
      `That rule still points at a mod in the pool; remove it by that mod's id (nothing was changed): ${[...new Set(live.map((m) => m.id))].join(", ")}.`,
    );
  }
  for (const r of matches) api.store?.dispatch(actions.removeModRule(gameId, source, r as never));
  const after = ((modPool(api, gameId)[source]?.rules ?? []) as ModRule[]);
  const left = after.filter((r) => namesReference(r.reference, reference) && (type === undefined || r.type === type));
  if (left.length > 0) {
    throw new ControlError("rule-unverified", `Vortex still holds ${left.length} rule(s) on ${source} naming ${reference}.`, 500, {
      rulesLeft: left,
    });
  }
  return {
    gameId,
    source,
    reference,
    stale: true,
    removed: matches.length,
    removedRules: matches.map((r) => ({ type: r.type, reference: r.reference })),
    sourceRules: after.map((r) => ({ type: r.type, reference: r.reference })),
    // The rule pointed at nothing, so no deployed file changes owner.
    deployNeeded: false,
  };
}

/**
 * Is the conflict between these two mods settled by a rule on either side?
 * Vortex's own test (mod-dependency-manager, `re`): a before/after/conflicts
 * rule on one mod whose reference matches the other.
 */
function orderRuleBetween(pool: Record<string, ModRecord>, a: string, b: string): { on: string; type: string } | undefined {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const src = pool[from];
    const dst = pool[to];
    if (src === undefined || dst === undefined) continue;
    const hit = ((src.rules ?? []) as ModRule[]).find((r) => ORDER_RULES.includes(String(r.type)) && refersTo(dst, r.reference));
    if (hit !== undefined) return { on: from, type: String(hit.type) };
  }
  return undefined;
}

type ConflictPair = {
  modId: string;
  modName: string;
  otherId: string;
  otherName: string;
  files: number;
  sampleFiles: string[];
  resolved: boolean;
  rule?: { on: string; type: string };
  /** Every contested file; kept for the identical check, not sent. */
  allFiles: string[];
  /** Byte-identical in both mods' staging: a conflict nothing needs to settle. */
  identical?: boolean;
};

/** Vortex's computed file conflicts, one entry per pair. `undefined` when Vortex has not computed them. */
function conflictPairs(api: types.IExtensionApi, gameId: string): ConflictPair[] | undefined {
  const raw = (api.getState() as { session?: { dependencies?: { conflicts?: Record<string, unknown[]> } } }).session
    ?.dependencies?.conflicts;
  if (raw === undefined || raw === null) return undefined;
  const pool = modPool(api, gameId);
  const seen = new Set<string>();
  const out: ConflictPair[] = [];
  for (const [modId, list] of Object.entries(raw)) {
    for (const c of Array.isArray(list) ? list : []) {
      const x = c as { otherMod?: { id?: string }; files?: unknown[] };
      const otherId = x.otherMod?.id;
      if (otherId === undefined) continue;
      const key = [modId, otherId].sort().join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      const rule = orderRuleBetween(pool, modId, otherId);
      const files = Array.isArray(x.files) ? x.files.map(String) : [];
      out.push({
        modId,
        modName: pool[modId] ? modName(pool[modId]!) : modId,
        otherId,
        otherName: pool[otherId] ? modName(pool[otherId]!) : otherId,
        files: files.length,
        sampleFiles: files.slice(0, 10),
        allFiles: files,
        resolved: rule !== undefined,
        ...(rule !== undefined ? { rule } : {}),
      });
    }
  }
  return out;
}

/**
 * Are the files these two mods fight over byte-identical in staging? Then the
 * conflict is Vortex's to report and nobody's to fix: whichever wins, the game
 * gets the same bytes (live: an Anatomy build and its dev copy, 6 files, same
 * md5). `undefined` when it cannot be told: a file missing, one too big to
 * hash in a reply, too many files, or no staging folder. Unknown is never
 * reported as identical.
 */
async function identicalInStaging(
  api: types.IExtensionApi,
  gameId: string,
  pair: ConflictPair,
  files: readonly string[],
): Promise<boolean | undefined> {
  const root = (selectors as unknown as { installPathForGame?: (s: unknown, g: string) => string }).installPathForGame?.(
    api.getState(),
    gameId,
  );
  const pool = modPool(api, gameId);
  const a = pool[pair.modId]?.installationPath;
  const b = pool[pair.otherId]?.installationPath;
  if (root === undefined || a === undefined || b === undefined || files.length === 0 || files.length > IDENTICAL_MAX_FILES) {
    return undefined;
  }
  const { hashFileSha256 } = await import("../archiveHashing");
  for (const f of files) {
    const pa = path.join(root, a, f);
    const pb = path.join(root, b, f);
    let sa: fs.Stats;
    let sb: fs.Stats;
    try {
      [sa, sb] = [fs.statSync(pa), fs.statSync(pb)];
    } catch {
      return undefined;
    }
    if (sa.size !== sb.size) return false;
    if (sa.size > IDENTICAL_MAX_BYTES) return undefined;
    if ((await hashFileSha256(pa)) !== (await hashFileSha256(pb))) return false;
  }
  return true;
}
const IDENTICAL_MAX_FILES = 200;
const IDENTICAL_MAX_BYTES = 256 * 1024 * 1024;

function versionMatchFor(mod: ModRecord, match: unknown): string {
  const version = str(mod.attributes?.["version"]);
  if (match === undefined || match === "any" || version === undefined) return "*";
  if (match === "compatible") return `^${version}`;
  if (match === "exact") return version;
  throw new ControlError("bad-request", `"versionMatch" must be "any", "compatible" or "exact".`);
}

// ─── plugins (gamebryo-plugin-management's state, through EH's own writer) ──

type PluginWant = { name: string; enabled: boolean };

function parsePluginWants(raw: unknown, key: string): PluginWant[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ControlError("bad-request", `"${key}" must be a non-empty array of {name, enabled}.`);
  }
  return raw.map((x, i) => {
    const e = x as { name?: unknown; enabled?: unknown };
    if (typeof e?.name !== "string" || e.name === "" || typeof e.enabled !== "boolean") {
      throw new ControlError("bad-request", `"${key}[${i}]" needs a string name and a boolean enabled.`);
    }
    return { name: e.name, enabled: e.enabled };
  });
}

/** Plugins act on the ACTIVE profile only: it is the one whose list lives in Vortex's state. */
function pluginProfile(api: types.IExtensionApi, body: VerbBody): string {
  const active = activeProfileId(api);
  const asked = str(body["profileId"]);
  if (active === undefined) throw new ControlError("no-profile", "Vortex has no active profile.", 409);
  if (asked !== undefined && asked !== active) {
    throw new ControlError(
      "not-active-profile",
      `Plugin state lives in the ACTIVE profile (${active}). Switch to ${asked} first (game.switchInstall when it belongs to another install).`,
      409,
    );
  }
  return active;
}

type PluginCheck = { unknown: string[]; wrongEnabled: string[]; outOfOrder: number };

/** Compares Vortex's plugin state with what was asked. `checkOrder` compares the relative order of known plugins. */
function checkPlugins(api: types.IExtensionApi, wants: readonly PluginWant[], checkOrder: boolean): PluginCheck {
  const known = new Map(readPluginList(api.getState()).map((p) => [toPluginId(p.name), p]));
  const unknown: string[] = [];
  const wrongEnabled: string[] = [];
  let outOfOrder = 0;
  let last = -Infinity;
  for (const w of wants) {
    const p = known.get(toPluginId(w.name));
    if (p === undefined) {
      unknown.push(w.name);
      continue;
    }
    // A game's own master is always enabled and never in loadOrder: asking to disable it is not a mismatch Vortex can fix.
    if (!p.isNative && p.enabled !== w.enabled) wrongEnabled.push(w.name);
    if (checkOrder && typeof p.loadOrder === "number") {
      if (p.loadOrder < last) outOfOrder += 1;
      last = p.loadOrder;
    }
  }
  return { unknown, wrongEnabled, outOfOrder };
}

async function settlePlugins(
  api: types.IExtensionApi,
  wants: readonly PluginWant[],
  checkOrder: boolean,
): Promise<PluginCheck> {
  let c = checkPlugins(api, wants, checkOrder);
  for (let waited = 0; (c.wrongEnabled.length > 0 || c.outOfOrder > 0) && waited < PLUGIN_SETTLE_MS; waited += 250) {
    await new Promise((r) => setTimeout(r, 250));
    c = checkPlugins(api, wants, checkOrder);
  }
  return c;
}

/**
 * Waits until Vortex's plugin state stops changing: quiet for PLUGIN_QUIET_MS,
 * capped at 10x that. Vortex's autosort runs LOOT a moment AFTER a plugin
 * change, so an order read straight after an apply can be a state that is
 * about to be replaced (live: verified "as given", re-sorted seconds later).
 */
async function waitForQuietPlugins(api: types.IExtensionApi): Promise<void> {
  const slice = (): unknown => (api.getState() as { loadOrder?: unknown }).loadOrder;
  let last = slice();
  let quietFor = 0;
  for (let waited = 0; quietFor < PLUGIN_QUIET_MS && waited < PLUGIN_QUIET_MS * 10; waited += 250) {
    await new Promise((r) => setTimeout(r, 250));
    const now = slice();
    quietFor = now === last ? quietFor + 250 : 0;
    last = now;
  }
}

/** What plugins.txt on DISK says, after Vortex has had a moment to flush it. The game reads this file, not Vortex's state. */
async function pluginsTxtOnDisk(
  api: types.IExtensionApi,
  gameId: string,
  wants: readonly PluginWant[],
  orderOnly = false,
): Promise<Record<string, unknown>> {
  const store = readDiscovery(api.getState(), gameId).store;
  /*
   * The game loads its own masters and the Creations in its .ccc without
   * plugins.txt, and Vortex (isNative) never writes them there. A restore
   * point lists them, so undo expected all 80 in the file and reported
   * "plugins-txt-not-written" after a good write (Skyrim-collection, SSE GOG,
   * 2026-12-15).
   */
  const native = new Set(readPluginList(api.getState()).filter((p) => p.isNative).map((p) => toPluginId(p.name)));
  // orderOnly: `enabled` in wants means nothing, so no enabled expectation is waited for or reported.
  const enabledWants = orderOnly ? [] : wants.filter((w) => !native.has(toPluginId(w.name)));
  const expectActive = new Set(enabledWants.filter((w) => w.enabled).map((w) => toPluginId(w.name)));
  const expectOff = new Set(enabledWants.filter((w) => !w.enabled).map((w) => toPluginId(w.name)));
  let file = await readUserPluginsTxt(gameId, store);
  for (let waited = 0; waited < PLUGIN_SETTLE_MS; waited += 500) {
    const active = new Set((file ?? []).filter((e) => e.enabled).map((e) => toPluginId(e.name)));
    if (file !== undefined && [...expectActive].every((id) => active.has(id)) && [...expectOff].every((id) => !active.has(id))) break;
    await new Promise((r) => setTimeout(r, 500));
    file = await readUserPluginsTxt(gameId, store);
  }
  if (file === undefined) return { read: false };
  const active = new Set(file.filter((e) => e.enabled).map((e) => toPluginId(e.name)));
  const missingActive = enabledWants.filter((w) => w.enabled && !active.has(toPluginId(w.name))).map((w) => w.name);
  // Asked off, still starred in the file: the game loads it.
  const unexpectedActive = enabledWants.filter((w) => !w.enabled && active.has(toPluginId(w.name))).map((w) => w.name);
  // Relative order of the asked-for plugins as the FILE has them: the game loads this, whatever Vortex's state says.
  const pos = new Map(file.map((e, i) => [toPluginId(e.name), i]));
  let outOfOrder = 0;
  let last = -1;
  const firstOutOfOrder: string[] = [];
  for (const w of wants) {
    const p = pos.get(toPluginId(w.name));
    if (p === undefined) continue;
    if (p < last) {
      outOfOrder += 1;
      if (firstOutOfOrder.length < 20) firstOutOfOrder.push(w.name);
    }
    last = Math.max(last, p);
  }
  return {
    read: true,
    entries: file.length,
    active: active.size,
    missingActive: missingActive.slice(0, 50),
    missingActiveCount: missingActive.length,
    unexpectedActive: unexpectedActive.slice(0, 50),
    unexpectedActiveCount: unexpectedActive.length,
    outOfOrder,
    firstOutOfOrder,
  };
}

/**
 * Vortex's state took the list, but plugins.txt (what the game loads) does
 * not have it: Vortex's plugin writer is not writing. alasdairn's PC,
 * 2026-12-04: plugins.apply returned ok:true with 2204 enabled in state while
 * plugins.txt kept its 15:59 mtime, without Hearthbrew.esp and with the
 * removed Grid Inventory.esp still starred. Plugins Vortex does not list are
 * left out: it cannot write those.
 */
export function pluginsTxtNotWritten(
  disk: Record<string, unknown>,
  unknown: readonly string[],
): { missingActive: string[]; unexpectedActive: string[] } | undefined {
  if (disk["read"] !== true) return undefined;
  const skip = new Set(unknown.map(toPluginId));
  const keep = (v: unknown): string[] =>
    (Array.isArray(v) ? (v as string[]) : []).filter((n) => !skip.has(toPluginId(n)));
  const missingActive = keep(disk["missingActive"]);
  const unexpectedActive = keep(disk["unexpectedActive"]);
  return missingActive.length > 0 || unexpectedActive.length > 0 ? { missingActive, unexpectedActive } : undefined;
}

function assertPluginsTxtWritten(disk: Record<string, unknown>, unknown: readonly string[]): void {
  const gap = pluginsTxtNotWritten(disk, unknown);
  if (gap === undefined) return;
  ehLog("warn", "plugins.txt.not-written", {
    missingActive: gap.missingActive.length,
    unexpectedActive: gap.unexpectedActive.length,
    first: [...gap.missingActive, ...gap.unexpectedActive].slice(0, 5),
  });
  throw new ControlError(
    "plugins-txt-not-written",
    `Vortex's state has the list, but plugins.txt on disk does not: ${gap.missingActive.length} plugin(s) should be ` +
      `enabled there and are not, ${gap.unexpectedActive.length} should be off and are still enabled. Vortex is not ` +
      `writing its plugin list; the game would load the file. Do not deploy; restart Vortex (it reloads plugins.txt from ` +
      `disk) and check again.`,
    500,
    { pluginsTxt: disk, ...gap },
  );
}

const lc = (v: unknown): string => String(v ?? "").toLowerCase();
const limitOf = (body: VerbBody, dflt: number): number => Math.max(1, Math.min(Number(body["limit"]) || dflt, 5000));

/** Script extender log folder name inside the game's My Games folder. */
const EXTENDER_LOG_DIR: Record<string, string> = { fallout4: "F4SE", fallout4vr: "F4SE", skyrimse: "SKSE", skyrimvr: "SKSE" };

type LogFile = { id: string; name: string; where: string; path: string; size: number; modified: string };

/**
 * The log files an agent may read, and nothing else: logs.read resolves an id
 * against this list, so no path from the caller ever reaches the filesystem.
 */
function listLogFiles(api: types.IExtensionApi): LogFile[] {
  const out: LogFile[] = [];
  const add = (where: string, dir: string, match: (name: string) => boolean, limit: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter(match);
    } catch {
      return;
    }
    const files = names
      .map((name) => {
        try {
          const st = fs.statSync(path.join(dir, name));
          return st.isFile() ? { name, st } : undefined;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is { name: string; st: fs.Stats } => x !== undefined)
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .slice(0, limit);
    for (const f of files) {
      out.push({ id: `${where}:${f.name}`, name: f.name, where, path: path.join(dir, f.name), size: f.st.size, modified: f.st.mtime.toISOString() });
    }
  };
  const gameId = getActiveGameId(api.getState());
  if (gameId !== undefined) {
    try {
      const docs = util.getVortexPath("documents");
      const loc = iniLocationFor(gameId, docs, readDiscovery(api.getState(), gameId).store);
      const ext = EXTENDER_LOG_DIR[gameId];
      if (loc !== undefined && ext !== undefined) {
        const dir = path.join(loc.dir, ext);
        add("crash", dir, (n) => /^crash[-_].*\.log$/i.test(n), 10);
        add("extender", dir, (n) => /\.log$/i.test(n) && !/^crash[-_]/i.test(n), 30);
      }
    } catch {
      // No documents folder or an unknown game: nothing to list there.
    }
  }
  try {
    add("event-horizon", getEventHorizonDir("logs"), (n) => /\.log$/i.test(n), 3);
  } catch {
    // EH writes no log file on this machine.
  }
  try {
    add("vortex", util.getVortexPath("userData"), (n) => /^vortex(_prev)?\.log$/i.test(n), 2);
  } catch {
    // Unknown user data folder.
  }
  return out;
}

/** A download's file on disk. */
function archivePathFor(api: types.IExtensionApi, gameId: string, archiveId: string): string {
  const dl = (api.getState() as unknown as { persistent?: { downloads?: { files?: Record<string, { localPath?: string }> } } })
    .persistent?.downloads?.files?.[archiveId];
  const folder = (selectors as unknown as { downloadPathForGame?: (s: unknown, g: string) => string }).downloadPathForGame?.(
    api.getState(),
    gameId,
  );
  if (dl?.localPath === undefined || folder === undefined) throw new ControlError("no-such-download", `No local file for download ${archiveId}.`, 404);
  const p = path.join(folder, dl.localPath);
  if (!fs.existsSync(p)) throw new ControlError("no-such-download", `The download's file is missing: ${p}.`, 404);
  return p;
}

/** The download to act on: `archiveId`, or a Nexus file downloaded (not installed) first. */
async function downloadFor(api: types.IExtensionApi, gameId: string, body: VerbBody): Promise<string> {
  const nexus = body["nexus"] as { modId?: unknown; fileId?: unknown } | undefined;
  if (nexus !== undefined) {
    if (typeof nexus.modId !== "number" || typeof nexus.fileId !== "number") {
      throw new ControlError("bad-request", `"nexus" needs numeric modId and fileId.`);
    }
    const id = await nexusDownloadOnly(api, gameId, nexus.modId, nexus.fileId);
    if (id === undefined) throw new ControlError("download-failed", `Vortex could not download ${nexus.modId}:${nexus.fileId}.`, 500);
    return id;
  }
  return need(body, "archiveId");
}

type Described = { description: FomodDescription | BasicDescription; mastersChecked: boolean };

/**
 * Reads an archive's installer without installing: its FOMOD tree, or what
 * the basic installer will see. `checkMasters` extracts the plugins the
 * installer can add, reads their masters, and marks options that would add a
 * plugin whose master nothing provides.
 */
async function readInstaller(api: types.IExtensionApi, archivePath: string, checkMasters: boolean): Promise<Described> {
  const [{ resolveSevenZip, sevenZipExtractFull }, { listArchiveContents }, { findModuleConfigEntry }, { makeReadEntry }, { decodeModuleConfig }] =
    await Promise.all([
      import("../manifest/sevenZip"),
      import("../manifest/archiveContents"),
      import("../manifest/selfCheckMod"),
      import("../manifest/runSelfChecks"),
      import("../manifest/parseModuleConfig"),
    ]);
  const sevenZip = resolveSevenZip();
  const listing = await listArchiveContents(sevenZip, archivePath);
  const paths = listing.entries.map((e) => e.path);
  const configEntry = findModuleConfigEntry(listing);
  if (configEntry === undefined) return { description: describeBasic(paths), mastersChecked: false };
  const raw = await makeReadEntry(sevenZip)(archivePath, configEntry);
  if (raw === undefined) throw new ControlError("installer-unreadable", `Could not read ${configEntry} from the archive.`, 500);
  // Option types that the plugin list settles (a patch NotUsable without its mod) are named up front.
  const pluginStates = new Map(readPluginList(api.getState()).map((p) => [p.name.toLowerCase(), p.enabled === true]));
  const d = annotateTypes(describeModuleConfig(decodeModuleConfig(raw), configEntry, paths), pluginStates);
  if (!checkMasters) return { description: d, mastersChecked: false };

  const entries = allPluginEntries(d).slice(0, 300);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eh-installer-"));
  try {
    if (entries.length > 0) await sevenZipExtractFull(sevenZip, archivePath, tmp, { raw: entries });
    const { readPluginMasters } = await import("../manifest/pluginMasters");
    const masters = new Map<string, string[]>();
    for (const e of entries) {
      const r = await readPluginMasters(path.join(tmp, ...e.split("/")));
      if (r.kind === "ok") masters.set(e, r.masters);
    }
    const installed = new Set(readPluginList(api.getState()).map((p) => p.name.toLowerCase()));
    return { description: annotateMasters(d, masters, installed), mastersChecked: true };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Runs an install, and if it opens a FOMOD wizard, answers it with `picks`
 * (the same verified routine as fomod.answer). A pick that does not fit the
 * wizard cancels it, so the install ends instead of waiting on a wizard
 * nobody will finish; the pick's error is what the caller gets.
 */
async function withPicks<T>(
  api: types.IExtensionApi,
  picks: FomodPick[] | undefined,
  run: () => Promise<T>,
): Promise<{ result: T; answered?: Record<string, unknown> }> {
  if (picks === undefined) return { result: await run() };
  const before = readFomod(api.getState())?.instanceId;
  let done = false;
  let answerError: unknown;
  const installing = run().finally(() => {
    done = true;
  });
  const answering = (async (): Promise<Record<string, unknown> | undefined> => {
    while (!done) {
      const w = readFomod(api.getState());
      if (w !== undefined && w.instanceId !== before) {
        try {
          return await answerWizard(api, { picks, finish: true });
        } catch (err) {
          answerError = err;
          api.events.emit(`fomod-installer-cancel-${w.instanceId}`);
          return undefined;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  })();
  let result: T;
  try {
    result = await installing;
  } catch (err) {
    await answering;
    throw answerError ?? err;
  }
  const answered = await answering;
  if (answerError !== undefined) throw answerError;
  return { result, ...(answered !== undefined ? { answered } : {}) };
}

/**
 * Turns back on every mod that was on before an install and is off now.
 *
 * Vortex's "Update current profile" (ifExisting "alongside") switches the
 * installed version OFF as soon as the question is answered, BEFORE the
 * installer runs (InstallManager, read in app.asar: `setModsEnabled(...,
 * [existingMod.id], false)` in the INSTALL_ACTION branch). An install that
 * then fails leaves neither version on: Fallout-collection, 2026-10-24, a
 * NotUsable pick in Improved Hostile Factions' wizard left 2.1.0 disabled and
 * three plugins without their master.
 */
function restoreEnabledBefore(
  api: types.IExtensionApi,
  gameId: string,
  profileBefore: string | undefined,
  enabledBefore: Record<string, { enabled?: boolean } | undefined>,
  except?: string,
): string[] {
  const profileId = activeProfileId(api);
  if (profileId === undefined || profileId !== profileBefore) return [];
  const pool = modPool(api, gameId);
  const restored: string[] = [];
  for (const [id, before] of Object.entries(enabledBefore)) {
    if (id === except || before?.enabled !== true || pool[id] === undefined) continue;
    if (enabledMap(api, profileId)[id]?.enabled === true) continue;
    api.store?.dispatch(actions.setModEnabled(profileId, id, true));
    if (enabledMap(api, profileId)[id]?.enabled === true) restored.push(id);
  }
  return restored;
}

/** Picks that land on an option NotUsable on this setup; empty when the installer cannot be read. */
/**
 * After a failed install switched mods back on: plugins of those mods that
 * were unticked before the install are unticked again. Switching a mod on
 * makes Vortex tick its plugins (one plugin, or a mod marked "enable all
 * plugins"), and it does so after reading the mod's files, so this watches
 * for a short while rather than looking once. Fallout-collection,
 * 2026-11-06: VOC's two previs plugins came back ticked and broke a master.
 */
export async function keepPluginsOff(
  api: types.IExtensionApi,
  restoredModIds: readonly string[],
  before: Readonly<Record<string, boolean>>,
  watchMs = 2000,
): Promise<string[]> {
  const mods = new Set(restoredModIds);
  const wasOff = (): Array<{ id: string; name: string }> =>
    readPluginList(api.getState())
      .filter((p) => p.modId !== undefined && mods.has(p.modId) && before[toPluginId(p.name)] === false)
      .map((p) => ({ id: toPluginId(p.name), name: p.name }));
  const keptOff = new Set<string>();
  for (let waited = 0; ; waited += 100) {
    const now = readEnabledState(api);
    for (const p of wasOff()) {
      if (now[p.id] !== true) continue;
      dispatchRaw(api, ACTION_SET_PLUGIN_ENABLED, { pluginName: p.name, enabled: false });
      keptOff.add(p.name);
    }
    if (waited >= watchMs) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return [...keptOff].sort();
}

async function notUsableFor(
  api: types.IExtensionApi,
  gameId: string,
  archiveId: string,
  picks: FomodPick[],
): Promise<ReturnType<typeof notUsablePicks>> {
  let wrongCount: PickCountProblem[] = [];
  let notUsable: ReturnType<typeof notUsablePicks> = [];
  try {
    const looked = await readInstaller(api, archivePathFor(api, gameId, archiveId), false);
    if (looked.description.kind === "fomod") {
      notUsable = notUsablePicks(looked.description, picks);
      wrongCount = pickCountProblems(looked.description, picks);
    }
  } catch (err) {
    // The wizard still checks every pick; this only saves a failed run.
    ehLog("warn", "control.install.pick-precheck-skipped", { archiveId, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
  /*
   * Refused here, before the install starts: the wizard would refuse the same
   * pick, but only after Vortex had switched the mod's older version off
   * (Fallout-collection, 2026-11-06, VOC "Previs Plugins" with no option).
   */
  if (wrongCount.length > 0) {
    ehLog("warn", "control.install.pick-count-refused", { archiveId, wrongCount: wrongCount.map((p) => `${p.step}/${p.group}: ${p.got}`) });
    throw new ControlError(
      "bad-pick",
      `Nothing was installed or switched off: ${wrongCount.map(describePickCountProblem).join(" ")}`,
      400,
      { archiveId, wrongCount },
    );
  }
  return notUsable;
}

/** Does this FOMOD ask anything? (A script whose steps hold no groups installs without a question.) */
function asksQuestions(d: FomodDescription | BasicDescription): d is FomodDescription {
  return d.kind === "fomod" && d.steps.some((s) => s.groups.some((g) => g.options.length > 0));
}

/**
 * Answers the open FOMOD wizard: applies each pick on its step, then Next or
 * Finish, until the wizard closes (or stops once the picks run out when
 * `finish` is false). Every pick and the close are verified.
 */
async function answerWizard(api: types.IExtensionApi, body: VerbBody): Promise<Record<string, unknown>> {
      const picks = body["picks"];
      if (!Array.isArray(picks)) throw new ControlError("bad-request", `"picks" must be an array of {group, options, step?}.`);
      const want = picks as FomodPick[];
      const finish = body["finish"] !== false;
      let view = readFomod(api.getState());
      if (view === undefined) throw new ControlError("no-installer", "No FOMOD wizard is open.", 409);
      const expect = str(body["expectModule"]);
      if (expect !== undefined && view.moduleName !== undefined && view.moduleName.toLowerCase() !== expect.toLowerCase()) {
        throw new ControlError("wrong-installer", `The open wizard is "${view.moduleName}", not "${expect}".`, 409, { wizard: view });
      }
      const instance = view.instanceId;
      const moduleName = view.moduleName;
      const used = new Set<number>();
      const applied: Array<Record<string, unknown>> = [];
      for (let guard = 0; guard < 64; guard += 1) {
        view = readFomod(api.getState());
        if (view === undefined || view.instanceId !== instance) break; // finished (or cancelled by the user)
        const step = view.steps[view.currentStep];
        if (step === undefined) break;
        for (let i = 0; i < want.length; i += 1) {
          if (used.has(i) || !pickAppliesTo(want[i]!, step)) continue;
          const r = resolvePick(step, want[i]!);
          if (!r.ok) throw new ControlError("bad-pick", r.reason, 400, { wizard: view, applied });
          api.events.emit(`fomod-installer-select-${instance}`, step.id, r.groupId, r.optionIds);
          const took = await settle(() => {
            const g = readFomod(api.getState())?.steps[step.index]?.groups.find((x) => x.id === r.groupId);
            return g !== undefined && r.optionIds.every((id) => g.options.find((o) => o.id === id)?.selected === true);
          });
          if (!took) throw new ControlError("pick-unverified", `The wizard did not take the selection in "${String(want[i]!.group)}".`, 500, { wizard: readFomod(api.getState()), applied });
          used.add(i);
          applied.push({ step: step.name, group: want[i]!.group, options: want[i]!.options });
        }
        const picksLeft = want.some((_, i) => !used.has(i));
        if (!finish && !picksLeft) break;
        const direction = continueDirection(view);
        const from = view.currentStep;
        api.events.emit(`fomod-installer-continue-${instance}`, direction, from);
        const moved = await settle(() => {
          const now = readFomod(api.getState());
          return now === undefined || now.instanceId !== instance || now.currentStep !== from;
        }, 15000);
        if (!moved) throw new ControlError("step-unverified", `The wizard did not move past step "${step.name}".`, 500, { wizard: readFomod(api.getState()), applied });
      }
      const still = readFomod(api.getState());
      const open = still !== undefined && still.instanceId === instance;
      const unused = want.filter((_, i) => !used.has(i));
      if (finish && open) throw new ControlError("not-finished", "The wizard is still open.", 500, { wizard: still, applied, unused });
      return {
        moduleName,
        finished: !open,
        applied,
        unused,
        ...(open ? { wizard: still } : {}),
        verified: { selections: applied.length, closed: !open },
      };
}

// ─── the verbs ─────────────────────────────────────────────────────────────

export const VERBS: Record<string, Verb> = {
  /**
   * A compact summary by default; `include: ["mods","plugins","downloads"]`
   * adds the long lists (a thousand-mod setup is a big reply).
   */
  state: {
    mutates: false,
    run: async (api, body) => {
      const state = api.getState();
      const gameId = getActiveGameId(state);
      if (gameId === undefined) return { gameId: null };
      const include = new Set(Array.isArray(body["include"]) ? (body["include"] as string[]) : String(body["include"] ?? "").split(","));
      const discovery = readDiscovery(state, gameId);
      const profileId = activeProfileId(api);
      const prof = profiles(api);
      const modState = enabledMap(api, profileId);
      const pool = modPool(api, gameId);
      const running = await gameRunning(api, gameId);
      const plugins = readPluginList(state);
      const downloads = downloadsFor(api, gameId);
      const enabledMods = Object.keys(pool).filter((id) => modState[id]?.enabled === true).length;
      const deployedFiles = await deployedFileCount(api, gameId);
      const vortexFlag = needToDeploy(api, gameId);
      /**
       * Vortex's own flag is not the whole answer: after a game folder is
       * repointed by hand it reads false while nothing at all is deployed
       * (measured on the owner's AE switch: 961 enabled mods, 0 files, flag
       * false). Enabled mods with zero deployed files need a deploy whatever
       * the flag says.
       */
      const emptyButEnabled = deployedFiles === 0 && enabledMods > 0;
      const out: Record<string, unknown> = {
        gameId,
        game: { path: discovery.path, store: discovery.store, executable: running.exe, running: running.running },
        profile: profileId !== undefined ? { id: profileId, name: prof[profileId]?.name } : null,
        profiles: Object.values(prof)
          .filter((p) => p.gameId === gameId)
          .map((p) => ({ id: p.id, name: p.name })),
        plugins: { autoSort: readsAutoSort(state) },
        deployment: {
          needed: vortexFlag || emptyButEnabled,
          vortexFlag,
          deployedFiles,
          ...(emptyButEnabled && !vortexFlag
            ? { reason: `${enabledMods} mods are enabled but nothing is deployed; Vortex's own flag says otherwise` }
            : {}),
        },
        counts: {
          mods: Object.keys(pool).length,
          enabledMods,
          plugins: plugins.length,
          enabledPlugins: plugins.filter((p) => p.enabled).length,
          downloads: downloads.length,
        },
        vortex: {
          notifications: notices(api)
            .filter((n) => n.type !== "activity")
            .map(({ type, title, message }) => ({ type, title, message })),
          openDialogs: openDialogs(api).map(({ type, title, text }) => ({ type, title, text })),
          openInstaller: fomodSummary(readFomod(state)) ?? null,
          externalChanges: externalChanges(api) ?? null,
          busy: busyNow(api),
        },
      };
      if (include.has("mods")) {
        const owner = await ownership(gameId, Object.keys(pool));
        out["mods"] = Object.values(pool).map((m) => modSummary(m, modState[m.id]?.enabled === true, owner[m.id]));
      }
      if (include.has("plugins")) {
        out["plugins"] = plugins.map((p) => ({
          name: p.name,
          enabled: p.enabled,
          loadOrder: p.loadOrder,
          modId: p.modId,
          native: p.isNative || undefined,
        }));
      }
      if (include.has("downloads")) out["downloads"] = downloads;
      return out;
    },
  },

  /** Filter the active game's mods: `name` (substring), `nexusModId`, `enabled`, `owner`, `limit`. */
  "mods.find": {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const pool = modPool(api, gameId);
      const modState = enabledMap(api, activeProfileId(api));
      const owner = await ownership(gameId, Object.keys(pool));
      const name = body["name"] !== undefined ? lc(body["name"]) : undefined;
      const nexusModId = body["nexusModId"] !== undefined ? Number(body["nexusModId"]) : undefined;
      const enabled = body["enabled"] === undefined ? undefined : body["enabled"] === true || body["enabled"] === "true";
      const matches = Object.values(pool)
        .map((m) => modSummary(m, modState[m.id]?.enabled === true, owner[m.id]))
        .filter(
          (m) =>
            (name === undefined || lc(m["name"]).includes(name) || lc(m["id"]).includes(name)) &&
            (nexusModId === undefined || Number((m["nexus"] as { modId?: unknown } | undefined)?.modId) === nexusModId) &&
            (enabled === undefined || m["enabled"] === enabled) &&
            (body["owner"] === undefined || m["owner"] === body["owner"]),
        );
      const limit = limitOf(body, 200);
      return { gameId, total: matches.length, mods: matches.slice(0, limit), truncated: matches.length > limit };
    },
  },

  /** Everything Vortex holds about one mod, plus its plugins and which profiles enable it. */
  "mod.get": {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const id = need(body, "id");
      const m = modPool(api, gameId)[id];
      if (m === undefined) throw new ControlError("no-such-mod", `No mod ${id} in ${gameId}.`, 404);
      const owner = (await ownership(gameId, [id]))[id];
      return {
        ...modSummary(m, enabledMap(api, activeProfileId(api))[id]?.enabled === true, owner),
        installationPath: m.installationPath,
        attributes: m.attributes ?? {},
        rules: m.rules ?? [],
        enabledIn: Object.values(profiles(api))
          .filter((p) => p.gameId === gameId && p.modState?.[id]?.enabled === true)
          .map((p) => ({ id: p.id, name: p.name })),
        plugins: readPluginList(api.getState())
          .filter((p) => p.modId === id)
          .map((p) => ({ name: p.name, enabled: p.enabled, loadOrder: p.loadOrder })),
      };
    },
  },

  /**
   * Every mod with a pending update, in one call (Fallout-collection,
   * 2026-10-05: it looped mod.get over ~800 mods). The same three signals
   * Vortex's own "Update available" filter ORs (vortexReportsUpdate).
   * `refresh: true` runs Vortex's update check against Nexus first. Default:
   * mods enabled in the active profile; `all: true` for every mod of the game.
   */
  "mods.updates": {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const refresh = body["refresh"] === true || body["refresh"] === "true";
      if (refresh) {
        const emitAndAwait = (api as unknown as { emitAndAwait?: (e: string, ...a: unknown[]) => Promise<unknown> })
          .emitAndAwait;
        if (emitAndAwait === undefined) {
          throw new ControlError("unsupported", "This Vortex build cannot run its update check from an extension.", 501);
        }
        await emitAndAwait.call(api, "check-mods-version", gameId, modPool(api, gameId), true);
      }
      const enabled = new Set(
        Object.entries(enabledMap(api, activeProfileId(api)))
          .filter(([, s]) => s?.enabled === true)
          .map(([id]) => id),
      );
      const all = body["all"] === true || body["all"] === "true";
      const pool = modPool(api, gameId);
      const mods = readCuratorMods(api.getState(), gameId, enabled)
        .filter((m) => all || m.enabled)
        .filter(vortexReportsUpdate)
        .map((m) => {
          const a = (pool[m.id]?.attributes ?? {}) as Record<string, unknown>;
          const changelog = a["newestChangelog"] as { content?: unknown } | string | undefined;
          return {
            id: m.id,
            name: m.name,
            enabled: m.enabled,
            version: m.version,
            newestVersion: m.newestVersion,
            fileId: m.nexusFileId,
            newestFileId: m.newestFileUnknown === true ? "unknown" : m.newestFileId,
            logicalFileName: str(a["logicalFileName"]),
            nexusModId: m.nexusModId,
            ...(m.frozenAtVersion !== undefined ? { frozenAtVersion: m.frozenAtVersion } : {}),
            changelog: typeof changelog === "string" ? changelog : str(changelog?.content),
          };
        })
        .sort((x, y) => x.name.localeCompare(y.name));
      const limit = limitOf(body, 1000);
      return {
        gameId,
        refreshed: refresh,
        scope: all ? "every mod of the game" : "mods enabled in the active profile",
        total: mods.length,
        mods: mods.slice(0, limit),
        truncated: mods.length > limit,
      };
    },
  },

  /** Every mod rule on a mod, and every rule other mods hold on it. */
  "mods.rules": {
    mutates: false,
    // `{id}` for one mod, or `{modIds: [...]}` for several (the shape mods.setEnabled takes).
    run: async (api, body) => {
      const gameId = activeGame(api);
      const pool = modPool(api, gameId);
      const refName = (ref: Record<string, unknown> | undefined): string | undefined => {
        const target = Object.values(pool).find((m) => refersTo(m, ref));
        return target !== undefined ? target.id : undefined;
      };
      const one = (id: string): Record<string, unknown> => {
        const mod = pool[id]!;
        return {
          id,
          name: modName(mod),
          rules: ((mod.rules ?? []) as ModRule[]).map((r) => ({ type: r.type, reference: r.reference, resolvesTo: refName(r.reference) })),
          heldByOthers: Object.values(pool)
            .filter((m) => m.id !== id)
            .flatMap((m) =>
              ((m.rules ?? []) as ModRule[]).filter((r) => refersTo(mod, r.reference)).map((r) => ({ from: m.id, fromName: modName(m), type: r.type })),
            ),
        };
      };
      if (body["modIds"] !== undefined) {
        const ids = needIds(body);
        enforce(guardKnownMods({ requested: ids, pool: new Set(Object.keys(pool)) }));
        return { gameId, mods: ids.map(one) };
      }
      const id = need(body, "id");
      if (pool[id] === undefined) throw new ControlError("no-such-mod", `No mod ${id} in ${gameId}.`, 404);
      return one(id);
    },
  },

  /** Plugins in load order: `enabled`, `name` (substring), `limit`. */
  plugins: {
    mutates: false,
    run: async (api, body) => {
      const name = body["name"] !== undefined ? lc(body["name"]) : undefined;
      const enabled = body["enabled"] === undefined ? undefined : body["enabled"] === true || body["enabled"] === "true";
      const list = readPluginList(api.getState()).filter(
        (p) => (name === undefined || lc(p.name).includes(name)) && (enabled === undefined || p.enabled === enabled),
      );
      const limit = limitOf(body, 2000);
      return {
        total: list.length,
        plugins: list.slice(0, limit).map((p) => ({ name: p.name, enabled: p.enabled, loadOrder: p.loadOrder, modId: p.modId })),
        truncated: list.length > limit,
      };
    },
  },

  /** The active game's downloads: `name` (substring), `state`, `limit`. */
  downloads: {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const name = body["name"] !== undefined ? lc(body["name"]) : undefined;
      const list = downloadsFor(api, gameId).filter(
        (d) => (name === undefined || lc(d["fileName"]).includes(name)) && (body["state"] === undefined || d["state"] === body["state"]),
      );
      const limit = limitOf(body, 500);
      return { gameId, total: list.length, downloads: list.slice(0, limit), truncated: list.length > limit };
    },
  },

  /**
   * Vortex's own computed file conflicts (for the ENABLED mods of the active
   * profile), one entry per pair, with whether a rule settles each. The
   * "There are unresolved file conflicts" notification names no mods; this
   * does. `modId?` narrows to one mod, `unresolvedOnly?` to what still needs
   * a rule.
   */
  conflicts: {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const pairs = conflictPairs(api, gameId);
      if (pairs === undefined) {
        return { gameId, calculated: false, note: "Vortex has not calculated conflicts yet (it does so after a deploy).", pairs: [] };
      }
      const modId = str(body["modId"]);
      const unresolvedOnly = body["unresolvedOnly"] === true || body["unresolvedOnly"] === "true";
      const list = pairs.filter(
        (p) => (modId === undefined || p.modId === modId || p.otherId === modId) && (!unresolvedOnly || !p.resolved),
      );
      const limit = limitOf(body, 500);
      const shown = list.slice(0, limit);
      // Unresolved pairs get the identical check (capped): those are the ones an agent would otherwise go and fix.
      let checked = 0;
      for (const p of shown) {
        if (p.resolved || checked >= 100) continue;
        checked += 1;
        const same = await identicalInStaging(api, gameId, p, p.allFiles);
        if (same !== undefined) p.identical = same;
      }
      return {
        gameId,
        calculated: true,
        total: list.length,
        unresolved: pairs.filter((p) => !p.resolved).length,
        unresolvedDifferent: shown.filter((p) => !p.resolved && p.identical !== true).length,
        pairs: shown.map(({ allFiles: _all, ...p }) => p),
        truncated: list.length > limit,
      };
    },
  },

  /**
   * The last GOOD plugin list Event Horizon's wipe guard saved for a profile
   * (default: the active one): names, order, enabled. Feed its entries to
   * plugins.apply to restore it.
   */
  "plugins.lastGood": {
    mutates: false,
    run: async (api, body) => {
      const profileId = str(body["profileId"]) ?? activeProfileId(api);
      if (profileId === undefined) throw new ControlError("no-profile", "No profile given and none active.", 409);
      const { loadSnapshot } = await import("../doctor/pluginWipeGuard");
      const s = loadSnapshot(profileId);
      if (s === undefined) throw new ControlError("no-snapshot", `No saved plugin list for profile ${profileId} yet.`, 404);
      const order = [...s.entries].sort((a, b) => (a.loadOrder ?? 1e9) - (b.loadOrder ?? 1e9));
      return { profileId, gameId: s.gameId, savedAt: s.savedAt, active: s.active, order: order.map((e) => ({ name: e.name, enabled: e.enabled })) };
    },
  },

  /**
   * An installer's whole tree BEFORE installing it: every step (and when it
   * shows), group (and its type), option (description, type and the
   * conditions that change it, flags it sets, files, the plugins it adds),
   * plus required files and conditional installs. A package with no FOMOD
   * reports what Vortex's basic installer sees. `checkMasters: true` reads the
   * plugins' masters and marks options that would add a plugin whose master
   * nothing provides. A Nexus file is downloaded, not installed.
   *
   *   { archiveId } | { nexus: { modId, fileId } }, checkMasters?
   */
  "installer.describe": {
    mutates: false,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const archiveId = await downloadFor(api, gameId, body);
      const archivePath = archivePathFor(api, gameId, archiveId);
      const r = await readInstaller(api, archivePath, body["checkMasters"] === true);
      return {
        archiveId,
        file: path.basename(archivePath),
        mastersChecked: r.mastersChecked,
        installer: r.description.kind === "fomod" ? publicDescription(r.description) : r.description,
      };
    },
  },

  /** The FOMOD wizard open right now: module, steps, groups, options and what is selected. `{open: false}` when none is. */
  fomod: {
    mutates: false,
    run: async (api) => {
      const view = readFomod(api.getState());
      return view === undefined ? { open: false } : { open: true, ...view };
    },
  },

  /**
   * Answers the open FOMOD wizard and walks it: on each step, applies the
   * picks meant for it, then Next (or Finish on the last visible step), until
   * the wizard closes or `finish: false` stops it after the picks run out.
   * Groups nobody picked keep the wizard's own defaults.
   *
   *   { picks: [{ group, options: [name|id, ...], step?: name|index }], finish?: true, expectModule? }
   *
   * Runs beside the queue: the install that opened the wizard is the command
   * the queue is waiting on.
   */
  /**
   * The Doctor's "Re-apply curator's order", for the collection that owns the
   * active profile's order: the install's own merge (repinCuratorOrder through
   * runHeal "repin-plugin-order"), so the player's own plugins stay under
   * their masters and his userlist rules hold. Not plugins.apply with the
   * manifest's list: that pins the list as given and has no idea where his own
   * plugins belong (Fallout-collection, 2026-11-17: 21 of 1,091 moved by a sort).
   *
   *   { dryRun?: true }   -> the status only
   */
  "loadOrder.reapply": {
    mutates: true,
    dryRun: true,
    restorePoint: true,
    run: async (api, body) => {
      const { assessActiveOrder, reapplyCuratorOrder } = await import("../doctor/loadOrderWatcher");
      const { canReapply, describeLoadOrder } = await import("../doctor/loadOrderStatus");
      const look = await assessActiveOrder(api);
      if (look.kind === "nothing") {
        throw new ControlError(
          "no-collection-order",
          look.reason === "no-active-game"
            ? "No game is active."
            : look.reason === "no-receipt"
              ? "No collection installed here recorded a load order."
              : `The active profile's order is no collection's. Collections: ${look.elsewhere.join("; ")}.`,
          409,
        );
      }
      const label = `${look.receipt.packageName} ${look.receipt.packageVersion ?? ""}`.trim();
      const said = describeLoadOrder(look.status);
      const before = {
        package: label,
        profile: look.receipt.vortexProfileName,
        status: look.status.kind,
        headline: said.headline,
        ...(look.status.kind === "drifted" ? { misordered: look.status.drift.misordered.map((m) => m.name) } : {}),
      };
      if (body["dryRun"] === true || look.status.kind === "matches") return { ...before, reapplied: false };
      if (!canReapply(look.status)) {
        throw new ControlError("cannot-reapply", `${said.headline}: nothing a re-apply can fix.`, 409, before);
      }
      const outcome = await reapplyCuratorOrder(api, look.receipt);
      if (outcome.kind !== "done") {
        throw new ControlError("reapply-blocked", outcome.kind === "blocked" ? outcome.reason : outcome.summary, 409, before);
      }
      await waitForQuietPlugins(api);
      const after = await assessActiveOrder(api);
      const afterKind = after.kind === "assessed" ? after.status.kind : after.reason;
      return {
        ...before,
        reapplied: true,
        summary: outcome.summary,
        after: afterKind,
        verified: { matches: afterKind === "matches" },
      };
    },
    describe: (_b, r) => (r["reapplied"] === true ? `re-applied ${String(r["package"])}'s load order` : `checked ${String(r["package"])}'s load order`),
  },

  /**
   * Presses a button on a dialog Vortex is showing right now, by its id (from
   * vortex.notifications) or its title. For the question that already opened
   * and that no command was there to answer (alasdairn, 2026-11-17: an older-
   * version question held a collection install at mod 1146 until a UI
   * Automation click).
   *
   *   { id?: string, title?: string, label: string }
   *
   * Never the owner's own confirmation ("An agent wants to …"): an agent
   * cannot say yes to itself. Runs beside the queue: the command waiting on the
   * dialog is usually the one in front.
   */
  "dialog.answer": {
    mutates: true,
    queue: false,
    run: async (api, body) => {
      const label = str(body["label"]);
      const id = str(body["id"]);
      const title = str(body["title"]);
      if (label === undefined || (id === undefined && title === undefined)) {
        throw new ControlError("bad-request", `Send "label" and the dialog's "id" or "title" (see vortex.notifications).`);
      }
      const open = rawDialogs(api);
      const matches = open.filter((d) => (id !== undefined ? d.id === id : d.title === title));
      if (matches.length === 0) {
        throw new ControlError("no-dialog", `No such dialog is open. Open: ${open.map((d) => `"${d.title ?? d.id}"`).join(", ") || "none"}.`, 409);
      }
      if (matches.length > 1) {
        throw new ControlError("ambiguous-dialog", `${matches.length} open dialogs are titled "${title}"; send its "id".`, 409, {
          ids: matches.map((d) => d.id),
        });
      }
      const d = matches[0]!;
      if ((d.title ?? "").startsWith(CONSENT_TITLE_PREFIX)) {
        throw new ControlError("owner-only", "That is the owner's own confirmation; only a person at the PC answers it.", 403);
      }
      if (!d.actions.includes(label)) {
        throw new ControlError("no-such-button", `The dialog's buttons are ${d.actions.map((a) => `"${a}"`).join(", ")}; none is "${label}".`, 409);
      }
      ehLog("info", "control.dialog.answer", { title: d.title, text: d.text.slice(0, 300), label });
      api.closeDialog?.(d.id, label, {});
      const closed = await settle(() => rawDialogs(api).every((x) => x.id !== d.id), 5000);
      if (!closed) throw new ControlError("answer-unverified", `The "${d.title ?? d.id}" dialog is still open.`, 500);
      return { title: d.title, pressed: label, verified: { dialogClosed: true } };
    },
    describe: (_b, r) => `pressed "${String(r["pressed"])}" on "${String(r["title"] ?? "a Vortex dialog")}"`,
  },

  "fomod.answer": {
    mutates: true,
    queue: false,
    run: async (api, body) => {
      return answerWizard(api, body);
    },
    describe: (_b, r) => `answered the ${String(r["moduleName"] ?? "FOMOD")} installer`,
  },

  /** Cancels the open FOMOD wizard (the install that opened it then fails as cancelled). */
  "fomod.cancel": {
    mutates: true,
    queue: false,
    run: async (api) => {
      const view = readFomod(api.getState());
      if (view === undefined) throw new ControlError("no-installer", "No FOMOD wizard is open.", 409);
      api.events.emit(`fomod-installer-cancel-${view.instanceId}`);
      const gone = await settle(() => readFomod(api.getState())?.instanceId !== view.instanceId);
      if (!gone) throw new ControlError("cancel-unverified", "The wizard is still open.", 500);
      return { moduleName: view.moduleName, cancelled: true, verified: { closed: true } };
    },
    describe: (_b, r) => `cancelled the ${String(r["moduleName"] ?? "FOMOD")} installer`,
  },

  /**
   * Answers "Plugin list changed outside Vortex" (Keep or Revert), then checks
   * plugins.txt and Vortex's order agree.
   *
   *   { answer: "keep"|"revert" }
   *
   * Runs beside the queue: nothing else writes plugins.txt until it is answered.
   */
  "pluginsChanged.answer": {
    mutates: true,
    queue: false,
    restorePoint: true,
    run: async (api, body) => {
      const r = await answerPluginsChanged(api, String(body["answer"] ?? ""));
      const disk = r["pluginsTxt"] as Record<string, unknown>;
      if (disk["read"] === true && Number(disk["outOfOrder"]) > 0) {
        throw new ControlError(
          "plugins-txt-order",
          `Answered ${String(r["pressed"])}, but plugins.txt has ${String(disk["outOfOrder"])} plugins out of Vortex's order.`,
          500,
          { pluginsTxt: disk },
        );
      }
      return r;
    },
    describe: (b) => `answered "Plugin list changed outside Vortex" with ${String(b["answer"])}`,
  },

  /**
   * Answers Vortex's External Changes dialog (files changed outside Vortex,
   * found before a deploy or purge), then waits for that deploy or purge to
   * finish and verifies it.
   *
   *   { all?: "revert"|"save"|"newer", mods?: {<mod or id>: answer}, files?: {<path>: answer}, cancel?: true }
   *
   * `answer` is accepted as `all`. A body naming none of them is refused, and
   * files no answer reached come back as `keptVortexDefault`.
   *
   * Runs beside the queue: the deploy it unblocks may be the queued command.
   */
  "externalChanges.answer": {
    mutates: true,
    queue: false,
    run: async (api, body) => {
      return answerExternalChanges(api, body);
    },
    describe: (b) => (b["cancel"] === true ? "cancelled at Vortex's External Changes" : "answered Vortex's External Changes"),
  },

  /**
   * The logs worth reading when something goes wrong: crash logs and script
   * extender logs from the game's My Games folder (Buffout 4 / Crash Logger
   * write there), Event Horizon's own log, and Vortex's. Newest first. Read
   * one with logs.read by its id.
   */
  "logs.list": {
    mutates: false,
    run: async (api) => {
      const out = listLogFiles(api).map(({ id, name, where, size, modified }) => ({ id, name, where, size, modified }));
      return { logs: out };
    },
  },

  /** One log from logs.list, by id: the last `tail` lines (default 400), or `head` lines from the top. */
  "logs.read": {
    mutates: false,
    run: async (api, body) => {
      const id = need(body, "id");
      const hit = listLogFiles(api).find((l) => l.id === id);
      if (hit === undefined) throw new ControlError("no-such-log", `No log ${id}. Use logs.list for the ids.`, 404);
      const raw = fs.readFileSync(hit.path);
      const text = raw.toString(raw.includes(0) ? "latin1" : "utf8");
      const lines = text.split(/\r?\n/);
      const head = Number(body["head"]);
      const tail = Number(body["tail"]) || 400;
      const picked = Number.isFinite(head) && head > 0 ? lines.slice(0, head) : lines.slice(-tail);
      const joined = picked.join("\n");
      return {
        id,
        name: hit.name,
        where: hit.where,
        totalLines: lines.length,
        returnedLines: picked.length,
        text: joined.length > 400_000 ? joined.slice(-400_000) : joined,
      };
    },
  },

  /**
   * The newest crash log (or `id` from logs.list), read and judged: the
   * exception, what its location means, and ranked suspects (DLLs, plugins,
   * files, scripts) with the Vortex mod each came from.
   */
  "diagnose.crash": {
    mutates: false,
    run: async (api, body) => {
      const all = listLogFiles(api);
      const id = str(body["id"]);
      const hit = id !== undefined ? all.find((l) => l.id === id) : all.find((l) => l.where === "crash");
      if (hit === undefined) {
        throw new ControlError(
          "no-crash-log",
          id !== undefined
            ? `No log ${id}. Use logs.list for the ids.`
            : "No crash log found. The game writes one only with a crash logger installed and enabled: Buffout 4 " +
                "(or Addictol) for Fallout 4, Crash Logger SSE for Skyrim. With none, the Windows event log still names " +
                "the faulting module.",
          404,
        );
      }
      const raw = fs.readFileSync(hit.path);
      const log = parseCrashLog(raw.toString(raw.includes(0) ? "latin1" : "utf8"));
      const gameId = activeGame(api);
      const pool = modPool(api, gameId);
      const ownerOf = (modId: string | undefined): Owner | undefined => {
        if (modId === undefined) return undefined;
        const m = pool[modId] ?? Object.values(pool).find((x) => x.installationPath === modId);
        return m === undefined ? undefined : { modId: m.id, modName: modName(m) };
      };
      const norm = (s: string): string => s.replace(/\\/g, "/").toLowerCase();
      const byBase = new Map<string, string>();
      const byRel = new Map<string, string>();
      try {
        const { captureDeploymentManifests } = await import("../deploymentManifest");
        for (const man of await captureDeploymentManifests(api, api.getState() as never, gameId)) {
          for (const f of man.files) {
            byRel.set(norm(f.relPath), f.source);
            byBase.set(path.basename(norm(f.relPath)), f.source);
          }
        }
      } catch {
        // No manifest: suspects are named without their mod.
      }
      const plugins = new Map(readPluginList(api.getState()).map((p) => [p.name.toLowerCase(), p.modId]));
      const { isBaseGameMaster, isCreationClubMaster } = await import("../manifest/pluginMasters");
      const verdict = judgeCrash(log, {
        dll: (f) => ownerOf(byBase.get(f.toLowerCase())),
        plugin: (f) => ownerOf(plugins.get(f.toLowerCase())),
        asset: (a) => {
          const n = norm(a);
          for (const [rel, source] of byRel) if (rel === n || rel.endsWith(`/${n}`) || n.endsWith(`/${rel}`)) return ownerOf(source);
          return undefined;
        },
        isBaseGame: (p) => isBaseGameMaster(p, gameId) || isCreationClubMaster(p),
      });
      return {
        log: { id: hit.id, name: hit.name, modified: hit.modified },
        ...(log.game !== undefined ? { game: log.game } : {}),
        ...(log.logger !== undefined ? { logger: log.logger } : {}),
        ...(log.exception !== undefined ? { exception: log.exception } : {}),
        ...verdict,
        callStackTop: log.callStack.slice(0, 8).map((f) => f.module),
        pluginsLoaded: log.loadedPlugins.length,
        next: "Explain the likely cause to the user, then check the top suspect (mod_get, diagnose_setup) before changing anything.",
      };
    },
  },

  /**
   * A health check of the active setup, as findings with a severity and a fix:
   * plugin limits, missing or late masters, the script extender and Address
   * Library against the installed game version, undeployed changes, and file
   * conflicts no rule settles.
   */
  "diagnose.setup": {
    mutates: false,
    run: async (api) => {
      const gameId = activeGame(api);
      type Finding = { severity: "error" | "warning" | "info"; code: string; message: string; fix?: string; details?: unknown };
      const findings: Finding[] = [];
      const add = (f: Finding): void => void findings.push(f);

      if (needToDeploy(api, gameId)) {
        add({ severity: "warning", code: "deploy-needed", message: "There are changes Vortex has not deployed: the game does not see them yet.", fix: "deploy" });
      }
      if (externalChanges(api) !== undefined) {
        add({ severity: "warning", code: "external-changes", message: "Vortex is waiting on its External Changes dialog.", fix: "external_changes_answer (see the handbook)" });
      }

      const { pluginCapabilityFor } = await import("../manifest/pluginCapability");
      const { readPluginHeader, isCreationClubMaster } = await import("../manifest/pluginMasters");
      const capability = pluginCapabilityFor(gameId);
      const all = readPluginList(api.getState());
      const { loadPositions, loadsBeforeMaster } = await import("./masterOrder");
      const enabled = all.filter((p) => p.enabled);
      // plugins.txt on disk, not Vortex's loadOrder numbers (see masterOrder).
      const position = loadPositions(enabled, await readUserPluginsTxt(gameId, readDiscovery(api.getState(), gameId).store));
      const known = new Map(all.map((p) => [p.name.toLowerCase(), p]));
      const isMasterFile = new Map<string, boolean>();
      const mastersOf: Array<{ p: (typeof enabled)[number]; masters: string[] }> = [];
      let light = 0;
      let medium = 0;
      let regular = 0;
      const unreadable: string[] = [];
      const queue = [...enabled];
      const worker = async (): Promise<void> => {
        for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
          if (p.filePath === undefined) {
            if (/\.esl$/i.test(p.name) && capability?.lightPlugins === true) light++;
            else regular++;
            continue;
          }
          const h = await readPluginHeader(p.filePath, capability);
          if (h.kind !== "ok") {
            unreadable.push(p.name);
            regular++;
            continue;
          }
          if (h.flags?.isLight === true || (/\.esl$/i.test(p.name) && capability?.lightPlugins === true)) light++;
          else if (h.flags?.isMedium === true) medium++;
          else regular++;
          isMasterFile.set(p.name.toLowerCase(), h.flags?.isMaster === true || /\.es[ml]$/i.test(p.name));
          mastersOf.push({ p, masters: h.masters });
        }
      };
      await Promise.all(Array.from({ length: 16 }, worker));
      for (const { p, masters } of mastersOf) {
        {
          for (const m of masters) {
            const at = position.get(m.toLowerCase());
            if (at === undefined) {
              const there = known.get(m.toLowerCase());
              add(
                there !== undefined
                  ? { severity: "error", code: "master-disabled", message: `${p.name} needs ${m}, which is installed but not enabled.`, fix: there.modId !== undefined ? `enable mod ${there.modId} and plugin ${m}` : `enable plugin ${m}` }
                  : isCreationClubMaster(m)
                    ? { severity: "error", code: "missing-cc-master", message: `${p.name} needs ${m}, Creation Club content that is not installed.`, fix: "the user needs that Creation Club item, or disable the plugin that needs it" }
                    : { severity: "error", code: "missing-master", message: `${p.name} needs ${m}, which is not installed. The game will not start (or crash on load) with it active.`, fix: `install the mod that provides ${m}, or disable ${p.name}` },
              );
            } else if (loadsBeforeMaster(p.name, m, position, (n) => isMasterFile.get(n.toLowerCase()))) {
              add({ severity: "error", code: "master-after", message: `${p.name} loads before its master ${m}.`, fix: `plugins_rule ${p.name} after ${m}, then plugins_sort` });
            }
          }
        }
      }
      if (capability !== undefined && regular > capability.regularSlots) {
        add({ severity: "error", code: "too-many-plugins", message: `${regular} full plugins are active; the game can load ${capability.regularSlots}.`, fix: "disable plugins, or ESL-flag small ones that are safe to flag" });
      }
      if (light > 4096) add({ severity: "error", code: "too-many-light-plugins", message: `${light} light plugins are active; the game can load 4096.` });
      if (unreadable.length > 0) {
        add({ severity: "info", code: "plugins-unreadable", message: `${unreadable.length} active plugins could not be read, so their masters were not checked.`, details: unreadable.slice(0, 20) });
      }

      let gameVersion: string | undefined;
      try {
        const { readNativeOnDisk, assessNativeOnDisk } = await import("../doctor/nativeOnDisk");
        const native = await readNativeOnDisk(api, gameId);
        if (native !== undefined) {
          gameVersion = native.gameVersion;
          const card = assessNativeOnDisk(native);
          if (card.status !== "healthy") {
            add({
              severity: card.status === "broken" ? "error" : "warning",
              code: "native-plugins",
              message: card.summary,
              fix: "install the script extender, Address Library and DLL builds made for this game version",
              details: card.detail.slice(0, 30),
            });
          }
        }
      } catch {
        // No executable to read: the native check is skipped, and says nothing.
      }

      try {
        const c = await VERBS["conflicts"]!.run(api, { unresolvedOnly: true, limit: 20 });
        const n = Number(c["unresolvedDifferent"] ?? 0);
        if (n > 0) {
          add({ severity: "warning", code: "unresolved-conflicts", message: `${n} pairs of mods overwrite each other's files and no rule says which wins.`, fix: "conflicts, then mods_rule for each pair" });
        }
      } catch {
        // Vortex has not computed conflicts yet.
      }

      const rank = { error: 0, warning: 1, info: 2 } as const;
      findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
      return {
        gameId,
        ...(gameVersion !== undefined ? { gameVersion } : {}),
        plugins: { active: enabled.length, full: regular, light, medium, fullLimit: capability?.regularSlots },
        ok: findings.every((f) => f.severity !== "error"),
        findings,
      };
    },
  },

  /** What Vortex is showing right now: notifications, and dialogs waiting for the user. */
  "vortex.notifications": {
    mutates: false,
    run: async (api) => ({
      notifications: notices(api).map(({ type, title, message }) => ({ type, title, message })),
      // Answer one with dialog.answer (its id and a button label).
      openDialogs: rawDialogs(api).map(({ id, type, title, text, actions }) => ({ id, type, title, text: text.slice(0, 500), actions })),
      // A FOMOD wizard waiting for answers: read it in full with `fomod`, answer it with `fomod.answer`.
      openInstaller: fomodSummary(readFomod(api.getState())) ?? null,
      // Vortex's External Changes dialog: answer it with externalChanges.answer.
      externalChanges: externalChanges(api) ?? null,
    }),
  },

  purge: {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      await guardClosed(api, gameId, body);
      const deployed = await deployedFileCount(api, gameId);
      await askOwner(api, {
        action: `purge ${gameId}`,
        lines: [`Take every mod file out of the game folder${deployed !== undefined ? ` (${deployed} files)` : ""}.`],
        consequence: "The mods stay installed; a deploy puts them back. Files the game or a tool changed in place are lost.",
      });
      const left = await purge(api, gameId);
      return { gameId, deployedFilesAfter: left, verified: { deployedFiles: left } };
    },
    describe: (_b, r) => `purged ${String(r["gameId"])}`,
  },

  deploy: {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const word = str(body["volatile"]);
      if (word !== undefined && !CHOICE_WORDS.includes(word as Choice)) {
        throw new ControlError("bad-request", `"volatile" is revert, save or newer, not "${word}".`);
      }
      await guardClosed(api, gameId, body);
      try {
        return { gameId, ...(await deploy(api, gameId)) };
      } catch (err) {
        if (word === undefined || !(err instanceof ControlError) || err.code !== "external-changes") throw err;
        return { gameId, ...(await answerVolatile(api, word as Choice, err)) };
      }
    },
    describe: (_b, r) => `deployed ${String(r["gameId"])}`,
  },

  "mods.setEnabled": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const ids = needIds(body);
      if (typeof body["enabled"] !== "boolean") throw new ControlError("bad-request", `"enabled" (boolean) is required.`);
      const profileId = str(body["profileId"]) ?? activeProfileId(api);
      const profile = profileId !== undefined ? profiles(api)[profileId] : undefined;
      if (profile === undefined || profile.gameId !== gameId) {
        throw new ControlError("bad-profile", `Profile ${profileId ?? "(none)"} is not a ${gameId} profile.`, 409);
      }
      enforce(guardKnownMods({ requested: ids, pool: new Set(Object.keys(modPool(api, gameId))) }));
      for (const id of ids) api.store?.dispatch(actions.setModEnabled(profile.id, id, body["enabled"] as boolean));
      const now = profiles(api)[profile.id]?.modState ?? {};
      const notApplied = ids.filter((id) => (now[id]?.enabled === true) !== body["enabled"]);
      if (notApplied.length > 0) {
        throw new ControlError("not-applied", `Vortex did not apply the change for: ${notApplied.join(", ")}.`, 500, {
          applied: ids.filter((id) => !notApplied.includes(id)),
          notApplied,
        });
      }
      return {
        profileId: profile.id,
        enabled: body["enabled"],
        modIds: ids,
        deployNeeded: true,
        verified: { enabledState: body["enabled"], modIds: ids },
      };
    },
    describe: (b) => `${b["enabled"] ? "enabled" : "disabled"} ${(b["modIds"] as unknown[]).length} mod(s)`,
  },

  /**
   * Sets a mod's name in BOTH places that show it: `customFileName`, what
   * Vortex's Mods tab shows and its own rename writes, and `name`, which is
   * what a collection build writes into the manifest (mods[].name and
   * source.archiveName). Writing only the first left Ivy 1.0.43 shipping
   * "Servitron-dev+2" (Fallout-collection, Ivy Rev 13). The first rename keeps
   * the original `name` in `ehNameBeforeRename`; an empty name clears the
   * rename and puts that back. Files, ids and rules are untouched.
   */
  "mods.rename": {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const id = str(body["id"]);
      if (id === undefined) throw new ControlError("bad-request", `"id" (a mod id from mods_find) is required.`);
      const raw = body["name"];
      if (typeof raw !== "string") throw new ControlError("bad-request", `"name" (string) is required; "" clears it.`);
      const name = raw.trim();
      if (name.length > 200) throw new ControlError("bad-request", `"name" is ${name.length} characters; at most 200.`);
      enforce(guardKnownMods({ requested: [id], pool: new Set(Object.keys(modPool(api, gameId))) }));
      const before = modPool(api, gameId)[id]!;
      const previousName = modName(before);
      const original = str(before.attributes?.["ehNameBeforeRename"]);
      const set = (key: string, value: unknown): void => {
        api.store?.dispatch(actions.setModAttribute(gameId, id, key, value));
      };
      if (name === "") {
        set("customFileName", undefined);
        if (original !== undefined) {
          set("name", original);
          set("ehNameBeforeRename", undefined);
        }
      } else {
        if (original === undefined && str(before.attributes?.["name"]) !== undefined) {
          set("ehNameBeforeRename", before.attributes!["name"]);
        }
        set("customFileName", name);
        set("name", name);
      }
      const now = modPool(api, gameId)[id];
      const stored = str(now?.attributes?.["customFileName"]);
      const storedName = str(now?.attributes?.["name"]);
      const applied = name === "" ? stored === undefined && (original === undefined || storedName === original) : stored === name && storedName === name;
      if (!applied) {
        throw new ControlError("not-applied", `Vortex did not apply the new name for ${id}.`, 500);
      }
      return {
        id,
        previousName,
        name: now !== undefined ? modName(now) : name,
        verified: { customFileName: stored ?? null, name: storedName ?? null },
      };
    },
    describe: (b) => `renamed ${String(b["previousName"])} to ${String(b["name"])}`,
  },

  /**
   * Ticks or unticks a mod's Vortex INI tweaks (the files in its "INI Tweaks"
   * folder), exactly as the mod's INI Tweaks tab does. A build records the
   * ticks as `enabledINITweaks`, and an install ticks them for players
   * (Skyrim-collection, Meridia - Handheld Settings, 2026-10-09: the owner was
   * away and the tab needs a click). Names are checked against the folder
   * when it can be read; the reply lists what is ticked now.
   *
   *   { id, enable?: [names], disable?: [names] }
   */
  "mods.iniTweaks": {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const id = str(body["id"]);
      if (id === undefined) throw new ControlError("bad-request", `"id" (a mod id from mods_find) is required.`);
      const names = (key: string): string[] =>
        Array.isArray(body[key]) ? (body[key] as unknown[]).filter((n): n is string => typeof n === "string" && n.trim() !== "") : [];
      const enable = names("enable");
      const disable = names("disable");
      if (enable.length + disable.length === 0) {
        throw new ControlError("bad-request", `Send "enable" and/or "disable": lists of INI tweak file names.`);
      }
      enforce(guardKnownMods({ requested: [id], pool: new Set(Object.keys(modPool(api, gameId))) }));
      const mod = modPool(api, gameId)[id]!;
      // What the mod's folder offers, when it can be read: a misspelt name is
      // refused instead of ticking a tweak that does not exist.
      const root = (selectors as unknown as { installPathForGame?: (s: unknown, g: string) => string }).installPathForGame?.(
        api.getState(),
        gameId,
      );
      let available: string[] | undefined;
      if (root !== undefined && mod.installationPath !== undefined) {
        try {
          const dir = fs
            .readdirSync(path.join(root, mod.installationPath), { withFileTypes: true })
            .find((d) => d.isDirectory() && d.name.toLowerCase() === "ini tweaks");
          if (dir !== undefined) available = fs.readdirSync(path.join(root, mod.installationPath, dir.name));
        } catch {
          available = undefined;
        }
      }
      if (available !== undefined) {
        const unknown = [...enable, ...disable].filter((n) => !available!.some((a) => a.toLowerCase() === n.toLowerCase()));
        if (unknown.length > 0) {
          throw new ControlError("unknown-tweaks", `Not in ${modName(mod)}'s INI Tweaks folder: ${unknown.join(", ")}.`, 400, { available });
        }
      }
      const spelled = (n: string): string => available?.find((a) => a.toLowerCase() === n.toLowerCase()) ?? n;
      const set = (actions as unknown as {
        setINITweakEnabled: (gameId: string, modId: string, tweak: string, enabled: boolean) => unknown;
      }).setINITweakEnabled;
      for (const n of enable) api.store?.dispatch(set(gameId, id, spelled(n), true) as never);
      for (const n of disable) api.store?.dispatch(set(gameId, id, spelled(n), false) as never);
      const now = ((modPool(api, gameId)[id] as { enabledINITweaks?: unknown } | undefined)?.enabledINITweaks ?? []) as string[];
      const has = (n: string): boolean => now.some((t) => t.toLowerCase() === spelled(n).toLowerCase());
      const notApplied = [...enable.filter((n) => !has(n)), ...disable.filter((n) => has(n))];
      if (notApplied.length > 0) {
        throw new ControlError("not-applied", `Vortex did not apply: ${notApplied.join(", ")}.`, 500, { enabled: now });
      }
      return { id, name: modName(mod), enabled: now, ...(available !== undefined ? { available } : {}) };
    },
    describe: (b) => `INI tweaks on ${String(b["name"] ?? b["id"])}: ${((b["enabled"] as unknown[]) ?? []).length} ticked`,
  },

  /** The last restore points, newest first: what each was taken before, and when. */
  "restorePoints.list": {
    mutates: false,
    run: async () => ({ points: loadRestorePoints().map(summarizePoint) }),
  },

  /**
   * Puts the active profile back as it was at a restore point (the newest by
   * default): enabled mods, mod rules, LOOT's userlist, and the plugin list.
   * Mods installed since are disabled, not removed; mods removed since are
   * named, with their archive, to install again. Does not deploy.
   */
  restore: {
    mutates: true,
    // Takes its own point, AFTER choosing the one to go back to: taken before,
    // it would itself be "the newest point" and the restore would change nothing.
    run: async (api, body) => {
      const points = loadRestorePoints();
      const wanted = str(body["id"]);
      const point = wanted !== undefined ? points.find((p) => p.id === wanted) : points[0];
      if (point === undefined) {
        throw new ControlError("no-restore-point", wanted !== undefined ? `No restore point ${wanted}.` : "No restore point has been taken yet.", 404);
      }
      const gameId = activeGame(api);
      const profileId = activeProfileId(api);
      if (point.gameId !== gameId || point.profileId !== profileId) {
        throw new ControlError(
          "not-active-profile",
          `Restore point ${point.id} is for ${point.gameId} profile ${point.profileId}; switch to it first.`,
          409,
        );
      }
      const ownPoint = takeRestorePoint(api, "restore");
      const plan = planRestore(point, readSetup(api, gameId, profileId));
      const done: string[] = [];
      if (plan.enable.length > 0) {
        await VERBS["mods.setEnabled"]!.run(api, { modIds: plan.enable, enabled: true, profileId });
        done.push(`enabled ${plan.enable.length}`);
      }
      if (plan.disable.length > 0) {
        await VERBS["mods.setEnabled"]!.run(api, { modIds: plan.disable, enabled: false, profileId });
        done.push(`disabled ${plan.disable.length}`);
      }
      for (const r of plan.modRulesToRemove) api.store?.dispatch(actions.removeModRule(gameId, r.modId, r.rule as never));
      for (const r of plan.modRulesToAdd) api.store?.dispatch(actions.addModRule(gameId, r.modId, r.rule as never));
      if (plan.modRulesToRemove.length + plan.modRulesToAdd.length > 0) {
        done.push(`mod rules -${plan.modRulesToRemove.length} +${plan.modRulesToAdd.length}`);
      }
      for (const r of plan.userlistToRemove) dispatchRaw(api, "REMOVE_USERLIST_RULE", r);
      if (plan.userlistToAdd.length > 0) {
        const { applyUserlist } = await import("../installer/applyUserlist");
        applyUserlist({ api, userlist: { plugins: plan.userlistToAdd, groups: [] } });
      }
      if (plan.userlistToRemove.length + plan.userlistToAdd.length > 0) {
        done.push(`LOOT rules -${plan.userlistToRemove.length} +${plan.userlistToAdd.length}`);
      }
      let plugins: Record<string, unknown> | undefined;
      if (plan.pluginOrder.length > 0) {
        plugins = await VERBS["plugins.apply"]!.run(api, { order: plan.pluginOrder });
        done.push(`plugin order (${plan.pluginOrder.length})`);
      }

      // Read back what was asked of the mods and their rules.
      const after = planRestore(point, readSetup(api, gameId, profileId));
      const left = {
        enable: after.enable,
        disable: after.disable,
        modRules: after.modRulesToRemove.length + after.modRulesToAdd.length,
        lootRules: after.userlistToRemove.length,
      };
      if (left.enable.length + left.disable.length + left.modRules + left.lootRules > 0) {
        throw new ControlError("restore-incomplete", "Vortex does not show everything restored.", 500, { left, done });
      }
      return {
        restoredTo: summarizePoint(point),
        done,
        installedSince: plan.installedSince,
        removedSince: plan.removedSince,
        ...(plugins !== undefined ? { plugins: plugins["verified"] ?? plugins } : {}),
        deployNeeded: true,
        ...(ownPoint !== undefined ? { restorePoint: ownPoint } : {}),
        verified: { enabledState: true, modRules: true, lootRules: true },
      };
    },
    describe: (_b, r) => `restored the setup from ${String((r["restoredTo"] as { at?: unknown } | undefined)?.at ?? "a restore point")}`,
  },

  /**
   * What disk cleanup could remove, with the evidence for each: old installs
   * another install supersedes, and every archive no mod points at, sorted by
   * how sure that is. Read-only; `cleanup.run` acts on ids from here.
   */
  "cleanup.plan": {
    mutates: false,
    run: async (api) => {
      const gameId = activeGame(api);
      const mods = curatorMods(api, gameId);
      // `enabled` is the active profile's; another profile of this game may still use the old copy.
      const gameProfiles = Object.values(profiles(api)).filter((p) => p.gameId === gameId);
      const enabledIn = (id: string): string[] =>
        gameProfiles.filter((p) => p.modState?.[id]?.enabled === true).map((p) => p.name ?? p.id);
      const side = (m: CuratorMod): Record<string, unknown> => ({
        modId: m.id,
        name: m.name,
        version: m.version,
        enabledIn: enabledIn(m.id),
      });
      const old = findSupersededMods(mods).map((r) => ({
        ...side(r.mod),
        archiveId: r.mod.archiveId,
        supersededBy: side(r.supersededBy),
        evidence: r.evidence,
        inUse: enabledIn(r.mod.id).length > 0,
      }));
      const buckets = bucketArchives(mods, readDownloads(api.getState(), gameId));
      const group = (b: ArchiveBucket): Record<string, unknown> => {
        const list = buckets.filter((x) => x.bucket === b);
        return {
          count: list.length,
          bytes: list.reduce((n, x) => n + x.entry.bytes, 0),
          archives: list.map(({ entry: e }) => ({
            downloadId: e.id,
            fileName: e.fileName,
            bytes: e.bytes,
            ...(e.nexusModId !== undefined ? { nexusModId: e.nexusModId } : {}),
            ...(e.nexusFileId !== undefined ? { nexusFileId: e.nexusFileId } : {}),
            ...(e.logicalFileName !== undefined ? { logicalFileName: e.logicalFileName } : {}),
          })),
        };
      };
      return {
        gameId,
        oldInstalls: {
          proven: old.filter((o) => o.evidence !== "same-page-only" && !o.inUse),
          provenButEnabled: old.filter((o) => o.evidence !== "same-page-only" && o.inUse),
          samePageOnly: old.filter((o) => o.evidence === "same-page-only"),
        },
        archives: {
          superseded: group("superseded"),
          samePageInstalled: group("samePageInstalled"),
          noInstall: group("noInstall"),
          noNexusId: group("noNexusId"),
          staleLinked: group("staleLinked"),
          referenced: buckets.filter((x) => x.bucket === "referenced").length,
        },
        note:
          "superseded: a strictly newer version of the same file is installed. samePageInstalled: its page has an " +
          "install, but not a newer version of this file (a newer download, another file): review. noInstall: nothing " +
          "from its page is installed. noNexusId: nothing to compare. staleLinked and referenced are never deleted. " +
          "provenButEnabled: the old copy is enabled in some profile (enabledIn), so it is in use. samePageOnly " +
          "installs share a page and nothing else: not evidence.",
      };
    },
  },

  /**
   * Removes the named installs, then deletes the named archives through
   * Vortex's own remove-download. Exact ids, all or nothing: an unknown id, an
   * archive a remaining mod still points at, or an installed mod's own file
   * refuses the whole request. After the removals each archive is checked
   * again on the real state, so one whose removal failed is kept.
   *
   *   { removeMods?: [modId], deleteArchives?: [downloadId], assumeGameClosed?, dryRun? }
   *
   * `dryRun: true` runs the same checks and returns what would be removed and
   * deleted; nothing is asked, removed or deleted.
   */
  "cleanup.run": {
    mutates: true,
    restorePoint: true,
    dryRun: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const list = (key: string): string[] => {
        const v = body[key] ?? [];
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) {
          throw new ControlError("bad-request", `"${key}" must be an array of ids.`);
        }
        return [...new Set(v as string[])];
      };
      const removeIds = list("removeMods");
      const archiveIds = list("deleteArchives");
      if (removeIds.length + archiveIds.length === 0) {
        throw new ControlError("bad-request", `Send "removeMods" and/or "deleteArchives" (ids from cleanup.plan).`);
      }
      const request = checkCleanupRequest({
        mods: curatorMods(api, gameId),
        downloads: readDownloads(api.getState(), gameId),
        removeModIds: removeIds,
        deleteArchiveIds: archiveIds,
      });
      if (request.problems.length > 0) {
        throw new ControlError("cleanup-refused", `Nothing was changed. ${request.problems.join(" ")}`, 400, {
          problems: request.problems,
        });
      }
      const bytes = request.deletions.reduce((n, d) => n + d.entry.bytes, 0);
      if (body["dryRun"] === true) {
        ehLog("info", "cleanup.agent.dry-run", { gameId, removeMods: removeIds.length, deleteArchives: archiveIds.length, bytesPlanned: bytes });
        return {
          dryRun: true,
          gameId,
          wouldRemove: request.removals.map((m) => ({ id: m.id, name: m.name })),
          wouldDelete: request.deletions.map((d) => ({ downloadId: d.entry.id, fileName: d.entry.fileName, bytes: d.entry.bytes, bucket: d.bucket })),
          bytesPlanned: bytes,
        };
      }
      if (removeIds.length > 0) await guardClosed(api, gameId, body);
      const owner = await ownership(gameId, removeIds);
      await askOwner(api, {
        action:
          `clean up: remove ${removeIds.length} mod${removeIds.length === 1 ? "" : "s"} and delete ` +
          `${archiveIds.length} archive${archiveIds.length === 1 ? "" : "s"} (${formatSize(bytes)})`,
        lines: [
          ...request.removals.map((m) => `Remove ${m.name}${owner[m.id] === "eh-installed" ? " (installed by a collection)" : ""}`),
          ...request.deletions.map((d) => `Delete ${d.entry.fileName} (${d.bucket})`),
        ],
        consequence: "Removed mods leave the staging folder. Deleted archives are gone; getting one back means downloading it again.",
      });
      ehLog("info", "cleanup.agent.start", { gameId, removeMods: removeIds.length, deleteArchives: archiveIds.length, bytesPlanned: bytes });

      const removed: Array<{ id: string; name: string; owner: string | undefined }> = [];
      const notRemoved: Array<{ id: string; name: string }> = [];
      if (removeIds.length > 0) {
        await uninstallMods(api, { gameId, modIds: removeIds }).catch((err: unknown) =>
          ehLog("warn", "cleanup.agent.remove-error", { err }),
        );
        const pool = modPool(api, gameId);
        for (const m of request.removals) {
          if (pool[m.id] === undefined) removed.push({ id: m.id, name: m.name, owner: owner[m.id] });
          else notRemoved.push({ id: m.id, name: m.name });
        }
      }

      // The premise again, on what Vortex now holds: a removal that failed still references its archive.
      const now = checkCleanupRequest({
        mods: curatorMods(api, gameId),
        downloads: readDownloads(api.getState(), gameId),
        removeModIds: [],
        deleteArchiveIds: archiveIds,
      });
      const free = new Set(now.deletions.map((d) => d.entry.id));
      const deleted: Array<{ downloadId: string; fileName: string; bytes: number }> = [];
      const skipped: Array<{ downloadId: string; fileName: string; why: string }> = [];
      const failed: Array<{ downloadId: string; fileName: string; why: string }> = [];
      for (const d of request.deletions) {
        const e = d.entry;
        if (!free.has(e.id)) {
          skipped.push({ downloadId: e.id, fileName: e.fileName, why: "a mod still points at it (its removal did not happen)" });
          continue;
        }
        const file = getModArchivePath(api.getState(), e.id, gameId);
        try {
          await new Promise<void>((resolve, reject) =>
            api.events.emit("remove-download", e.id, (err?: Error | null) => (err ? reject(err) : resolve()), { silent: true, confirmed: true }),
          );
        } catch (err) {
          failed.push({ downloadId: e.id, fileName: e.fileName, why: String((err as Error)?.message ?? err) });
          continue;
        }
        const recordGone = readDownloads(api.getState(), gameId).every((x) => x.id !== e.id);
        const fileGone = file === undefined || !fs.existsSync(file);
        if (recordGone && fileGone) deleted.push({ downloadId: e.id, fileName: e.fileName, bytes: e.bytes });
        else failed.push({ downloadId: e.id, fileName: e.fileName, why: !fileGone ? `the file is still at ${file}` : "Vortex still lists the download" });
      }
      const bytesFreed = deleted.reduce((n, x) => n + x.bytes, 0);
      ehLog("info", "cleanup.agent.done", {
        removed: removed.length,
        notRemoved: notRemoved.map((m) => m.name),
        deleted: deleted.length,
        skipped: skipped.map((s) => s.fileName),
        failed: failed.map((f) => `${f.fileName}: ${f.why}`),
        bytesFreed,
      });
      const outcome = { gameId, removed, notRemoved, deleted, skipped, failed, bytesFreed, deployNeeded: removed.length > 0 };
      if (notRemoved.length + skipped.length + failed.length > 0) {
        throw new ControlError(
          "cleanup-incomplete",
          `${notRemoved.length} removal(s) did not happen, ${skipped.length} archive(s) kept because of that, ` +
            `${failed.length} deletion(s) failed. Everything else is done.`,
          500,
          outcome,
        );
      }
      return { ...outcome, verified: { goneFromPool: removed.map((m) => m.id), downloadsGone: deleted.map((d) => d.downloadId) } };
    },
    describe: (_b, r) =>
      `cleaned up: removed ${(r["removed"] as unknown[]).length} mod(s), deleted ${(r["deleted"] as unknown[]).length} archive(s)`,
  },

  "mods.remove": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const ids = needIds(body);
      const pool = modPool(api, gameId);
      enforce(guardKnownMods({ requested: ids, pool: new Set(Object.keys(pool)) }));
      await guardClosed(api, gameId, body);
      guardNotDeploying(api, "removing (Vortex undeploys a mod before deleting it)");
      const owner = await ownership(gameId, ids);
      const described = ids.map((id) => ({ id, name: modName(pool[id]!), owner: owner[id] }));
      await askOwner(api, {
        action: `remove ${ids.length} mod${ids.length === 1 ? "" : "s"}`,
        lines: described.map((d) => `${d.name}${d.owner === "eh-installed" ? " (installed by a collection)" : ""}`),
        consequence: "Removing deletes the mod's files from Vortex's staging folder. Getting it back means installing it again.",
      });
      await uninstallMods(api, { gameId, modIds: ids });
      const after = modPool(api, gameId);
      const removed = described.filter((d) => after[d.id] === undefined);
      const notRemoved = described.filter((d) => after[d.id] !== undefined);
      if (notRemoved.length > 0) {
        throw new ControlError(
          "remove-incomplete",
          `${notRemoved.length} of ${ids.length} mods are still in the pool: ${notRemoved.map((d) => d.id).join(", ")}.`,
          500,
          { removed, notRemoved },
        );
      }
      return { gameId, removed, notRemoved: [], verified: { goneFromPool: ids } };
    },
    describe: (_b, r) => `removed ${(r["removed"] as unknown[]).length} mod(s)`,
  },

  /**
   * Adds or removes a mod rule: `source` loads `type` (before/after/conflicts/
   * requires/recommends) `reference`. Mirrors Vortex's own conflict editor:
   * an order rule first replaces any before/after/conflicts rule the source
   * already has on that mod, so the pair never carries two contradicting
   * ones. Read back from Vortex before it answers.
   *
   *   { source, type, reference, versionMatch?: "any"|"compatible"|"exact" }
   *   { source, reference, remove: true, type? }
   */
  "mods.rule": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const source = need(body, "source");
      const reference = need(body, "reference");
      if (source === reference) throw new ControlError("bad-request", "A mod cannot have a rule on itself.");
      const remove = body["remove"] === true;
      const type = str(body["type"]);
      // A rule left behind by a mod that is gone (a stale import, a replaced
      // file) names a reference nothing in the pool answers to, and those are
      // exactly the rules that need removing (Meridia carried 7, shipped as
      // "skipped rules (7)", Skyrim-collection 2026-12-25). Removal may name it
      // by the rule's own id, idHint or archiveId; only rules that resolve to
      // no mod at all are touched, so a live mod's rule still needs its id.
      if (remove && Object.keys(modPool(api, gameId)).includes(source) && modPool(api, gameId)[reference] === undefined) {
        return removeStaleRules(api, gameId, source, reference, type);
      }
      enforce(guardKnownMods({ requested: [source, reference], pool: new Set(Object.keys(modPool(api, gameId))) }));
      if (!remove && (type === undefined || !RULE_TYPES.includes(type))) {
        throw new ControlError("bad-request", `"type" must be one of ${RULE_TYPES.join(", ")}.`);
      }
      const pool = modPool(api, gameId);
      const src = pool[source]!;
      const ref = pool[reference]!;
      const existing = ((src.rules ?? []) as ModRule[]).filter((r) => refersTo(ref, r.reference));
      const toRemove = remove
        ? existing.filter((r) => type === undefined || r.type === type)
        : ORDER_RULES.includes(type!)
          ? existing.filter((r) => ORDER_RULES.includes(String(r.type)))
          : existing.filter((r) => r.type === type);
      for (const r of toRemove) api.store?.dispatch(actions.removeModRule(gameId, source, r as never));
      let added: ModRule | undefined;
      if (!remove) {
        added = { type, reference: { id: reference, versionMatch: versionMatchFor(ref, body["versionMatch"]) } };
        api.store?.dispatch(actions.addModRule(gameId, source, added as never));
      }

      // Read back what Vortex now holds for this pair.
      const after = modPool(api, gameId);
      const now = ((after[source]?.rules ?? []) as ModRule[]).filter((r) => refersTo(after[reference]!, r.reference));
      const ok = remove
        ? !now.some((r) => type === undefined || r.type === type)
        : now.some((r) => r.type === type) &&
          (!ORDER_RULES.includes(type!) || now.filter((r) => ORDER_RULES.includes(String(r.type))).length === 1);
      if (!ok) {
        throw new ControlError("rule-unverified", `Vortex's rules for ${source} -> ${reference} are not what was asked.`, 500, {
          rulesOnPair: now,
        });
      }
      // The other mod may carry its own order rule on this one; say so, since two
      // rules that disagree make a cycle Vortex will complain about.
      const otherSide = ((after[reference]?.rules ?? []) as ModRule[])
        .filter((r) => ORDER_RULES.includes(String(r.type)) && refersTo(after[source]!, r.reference))
        .map((r) => ({ type: r.type }));
      const pair = conflictPairs(api, gameId)?.find(
        (p) => (p.modId === source && p.otherId === reference) || (p.modId === reference && p.otherId === source),
      );
      return {
        gameId,
        source,
        reference,
        ...(remove ? { removed: toRemove.length } : { type, replaced: toRemove.map((r) => r.type) }),
        /** Only the rules between these two mods. */
        rulesOnPair: now.map((r) => ({ type: r.type, reference: r.reference })),
        /** Every rule the source mod holds, on any mod. */
        sourceRules: ((after[source]?.rules ?? []) as ModRule[]).map((r) => ({ type: r.type, reference: r.reference })),
        otherSideRules: otherSide,
        conflict: pair === undefined ? null : { files: pair.files, resolved: pair.resolved },
        deployNeeded: true,
        verified: { rulesOnPair: now.map((r) => r.type) },
      };
    },
    describe: (b) =>
      b["remove"] === true
        ? `removed a rule ${String(b["source"])} -> ${String(b["reference"])}`
        : `rule: ${String(b["source"])} ${String(b["type"])} ${String(b["reference"])}`,
  },

  /**
   * Enable or disable plugins by name in the ACTIVE profile. Names Vortex
   * does not list are reported, not failed. Read back from Vortex's state,
   * and plugins.txt on disk is checked once Vortex has flushed it.
   *
   *   { names: [...], enabled, profileId? }
   */
  "plugins.setEnabled": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const profileId = pluginProfile(api, body);
      const names = body["names"];
      if (!Array.isArray(names) || names.length === 0 || names.some((n) => typeof n !== "string" || n === "")) {
        throw new ControlError("bad-request", `"names" must be a non-empty array of plugin file names.`);
      }
      if (typeof body["enabled"] !== "boolean") throw new ControlError("bad-request", `"enabled" (boolean) is required.`);
      const wants = (names as string[]).map((name) => ({ name, enabled: body["enabled"] as boolean }));
      const current = readEnabledState(api);
      // A plugin Vortex lists but whose load-order entry has no enabled flag
      // (a name it knew unticked, now supplied by another mod) is OFF, as
      // checkPlugins reads it. Skipping it left it off and failed the check
      // (Fallout-collection, Ivy stand-in mod, 2026-12-12).
      const listed = new Map(readPluginList(api.getState()).map((p) => [toPluginId(p.name), p]));
      let changed = 0;
      for (const w of wants) {
        const id = toPluginId(w.name);
        const plugin = listed.get(id);
        const now = current[id] ?? (plugin !== undefined && !plugin.isNative ? false : undefined);
        if (now === undefined || now === w.enabled) continue;
        dispatchRaw(api, ACTION_SET_PLUGIN_ENABLED, { pluginName: w.name, enabled: w.enabled });
        changed += 1;
      }
      api.events.emit("collection-postprocess-complete", gameId, "event-horizon-control");
      const check = await settlePlugins(api, wants, false);
      if (check.wrongEnabled.length > 0) {
        throw new ControlError("plugins-unverified", `${check.wrongEnabled.length} plugins did not take the new state.`, 500, {
          wrongEnabled: check.wrongEnabled,
          unknown: check.unknown,
        });
      }
      const disk = await pluginsTxtOnDisk(api, gameId, wants);
      assertPluginsTxtWritten(disk, check.unknown);
      return {
        gameId,
        profileId,
        changed,
        unknown: check.unknown,
        pluginsTxt: disk,
        verified: { state: "matches", pluginsTxt: disk["read"] === true && disk["missingActiveCount"] === 0 },
      };
    },
    describe: (b, r) => `${b["enabled"] ? "enabled" : "disabled"} ${String(r["changed"])} plugin(s)`,
  },

  /**
   * Replays a known plugin list into the ACTIVE profile: order AND enabled
   * state, through the same writer EH's installer uses (pin via
   * set-plugin-list without disabling the user's own plugins, correct only
   * the enabled states that differ, flush plugins.txt). `sort: true` lets
   * LOOT place plugins the list does not mention afterwards; default off, so
   * the list is kept exactly.
   *
   *   { order: [{name, enabled}, ...], profileId?, sort? }
   */
  "plugins.apply": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const profileId = pluginProfile(api, body);
      const wants = parsePluginWants(body["order"], "order");
      const sort = body["sort"] === true;
      const applied = await applyPluginOrder({
        api,
        gameId,
        collectionId: "event-horizon-control",
        order: wants.map((w) => ({ name: w.name, enabled: w.enabled })),
        skipSort: !sort,
      });
      if (!applied.pinned) {
        throw new ControlError("plugins-not-applied", applied.notes.join("; ") || "Vortex did not take the order.", 500, {
          notes: applied.notes,
        });
      }
      // A LOOT sort may legitimately move plugins, so order is only checked when the list is meant to be kept exactly.
      const autoSort = readsAutoSort(api.getState());
      await settlePlugins(api, wants, !sort); // the apply itself landed
      await waitForQuietPlugins(api); // ...and whatever Vortex's autosort does next has happened
      /*
       * With autosort on, Vortex starts LOOT well after the change, later than
       * the quiet window above (Fallout-collection, 2026-11-06: verified
       * "matches" at 22:46:23Z, re-sorted at 22:46:33Z). So the apply watches
       * for that sort, and checks the order only after it has had its turn.
       */
      const sortWatch =
        autoSort === true && !sort
          ? await waitForPluginSortIdle(() => api.getState(), { quietMs: PLUGIN_QUIET_MS * 7, capMs: PLUGIN_SORT_CAP_MS })
          : undefined;
      const check = checkPlugins(api, wants, !sort);
      const resortHint =
        autoSort === true && !sort
          ? "Vortex's autosort is ON and re-sorted after the apply: an exact order only survives it through LOOT " +
            "userlist rules (plugins.rule) or with autosort off (plugins.setAutoSort)."
          : undefined;
      if (check.wrongEnabled.length > 0 || check.outOfOrder > 0) {
        throw new ControlError(
          check.wrongEnabled.length === 0 && resortHint !== undefined ? "resorted-after-apply" : "plugins-unverified",
          `${check.wrongEnabled.length} plugins have the wrong enabled state and ${check.outOfOrder} are out of order` +
            (resortHint !== undefined ? `. ${resortHint}` : "."),
          500,
          {
            wrongEnabled: check.wrongEnabled.slice(0, 100),
            outOfOrder: check.outOfOrder,
            unknown: check.unknown,
            autoSort,
            ...(sortWatch !== undefined ? { sortWatch } : {}),
            notes: applied.notes,
          },
        );
      }
      const disk = await pluginsTxtOnDisk(api, gameId, wants);
      assertPluginsTxtWritten(disk, check.unknown);
      if (!sort && disk["read"] === true && Number(disk["outOfOrder"]) > 0) {
        throw new ControlError(
          "plugins-txt-order",
          `Vortex's state has the order, but plugins.txt on disk has ${String(disk["outOfOrder"])} of the plugins out of it` +
            (resortHint !== undefined ? `. ${resortHint}` : "."),
          500,
          { pluginsTxt: disk, autoSort },
        );
      }
      return {
        gameId,
        profileId,
        entries: wants.length,
        enabledCorrections: applied.enabledCorrections,
        sorted: applied.sorted,
        autoSort,
        ...(sortWatch !== undefined ? { sortWatch } : {}),
        unknown: check.unknown,
        notes: applied.notes,
        pluginsTxt: disk,
        verified: {
          state: "matches",
          order: sort ? "sorted by LOOT" : "as given, after Vortex went quiet",
          pluginsTxt: disk["read"] === true && disk["missingActiveCount"] === 0 && (sort || disk["outOfOrder"] === 0),
        },
      };
    },
    describe: (_b, r) => `applied a ${String(r["entries"])}-plugin list`,
  },

  /**
   * A LOOT userlist rule between two plugins: the kind of order that SURVIVES
   * Vortex's autosort, which a pinned order does not. Through the installer's
   * own applyUserlist (verified in state.userlist).
   *
   *   { name, type: "after"|"before"|"requires"|"incompatible", reference, sort? }
   *   { name, type, reference, remove: true }
   *
   * "before" is stored the way LOOT stores it: `reference` loads after `name`.
   * `sort: true` runs LOOT now and checks the two plugins came out in that order.
   */
  "plugins.rule": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const name = need(body, "name");
      const reference = need(body, "reference");
      const type = need(body, "type");
      if (!["after", "before", "requires", "incompatible"].includes(type)) {
        throw new ControlError("bad-request", `"type" must be after, before, requires or incompatible.`);
      }
      if (toPluginId(name) === toPluginId(reference)) throw new ControlError("bad-request", "A plugin cannot have a rule on itself.");
      // LOOT's storage: `owner` carries the list, `target` is in it.
      const [owner, target] = type === "before" ? [reference, name] : [name, reference];
      const kind = type === "requires" ? "req" : type === "incompatible" ? "inc" : "after";
      const listOf = (): string[] => {
        const pl = ((api.getState() as { userlist?: { plugins?: Array<Record<string, unknown>> } }).userlist?.plugins ?? []).find(
          (p) => typeof p["name"] === "string" && toPluginId(p["name"] as string) === toPluginId(owner),
        );
        const list = (pl?.[kind] as unknown[] | undefined) ?? [];
        return list.map((r) => toPluginId(typeof r === "string" ? r : String((r as { name?: unknown })?.name ?? "")));
      };
      const has = (): boolean => listOf().includes(toPluginId(target));

      if (body["remove"] === true) {
        if (has()) {
          dispatchRaw(api, "REMOVE_USERLIST_RULE", {
            pluginId: owner,
            reference: target,
            type: kind === "req" ? "requires" : kind === "inc" ? "incompatible" : "after",
          });
        }
        if (has()) throw new ControlError("plugin-rule-unverified", `The ${type} rule ${owner} -> ${target} is still in LOOT's userlist.`, 500);
        return { gameId, name, type, reference, removed: true, verified: { inUserlist: false } };
      }

      const { applyUserlist } = await import("../installer/applyUserlist");
      const r = applyUserlist({ api, userlist: { plugins: [{ name: owner, [kind]: [target] }], groups: [] } });
      if (!has()) {
        throw new ControlError(
          "plugin-rule-unverified",
          r.skipped[0]?.reason ?? `LOOT's userlist does not show ${owner} ${kind} ${target}.`,
          500,
          { skipped: r.skipped },
        );
      }
      const out: Record<string, unknown> = {
        gameId,
        name,
        type,
        reference,
        stored: { plugin: owner, [kind]: target },
        autoSort: readsAutoSort(api.getState()),
        verified: { inUserlist: true },
      };
      if (body["sort"] === true && kind === "after") {
        /**
         * The rule and a just-installed plugin reach LOOT a moment after the
         * dispatch: live, a sort run at once left a plugin installed seconds
         * earlier at 245 vs prp.esp at 753, and a plain sort just after put it
         * at 765. So wait for Vortex to go quiet first, and give LOOT up to
         * three sorts, each after a longer pause, before calling the rule
         * ineffective.
         */
        let a: number | undefined;
        let b: number | undefined;
        let ordered: boolean | undefined;
        let attempts = 0;
        for (; attempts < 3; ) {
          attempts += 1;
          await waitForQuietPlugins(api);
          await new Promise((r) => setTimeout(r, PLUGIN_QUIET_MS * (attempts - 1)));
          await new Promise<void>((resolve, reject) =>
            api.events.emit("autosort-plugins", true, (err: Error | null | undefined) => (err ? reject(err) : resolve())),
          );
          await waitForQuietPlugins(api);
          const pos = new Map(readPluginList(api.getState()).map((p) => [toPluginId(p.name), p.loadOrder]));
          a = pos.get(toPluginId(owner));
          b = pos.get(toPluginId(target));
          ordered = typeof a === "number" && typeof b === "number" ? a > b : undefined;
          if (ordered !== false) break;
        }
        if (ordered === false) {
          throw new ControlError(
            "plugin-rule-not-effective",
            `After ${attempts} LOOT sorts ${owner} still loads before ${target}. The rule is stored; another rule or group may outrank it.`,
            500,
            { positions: { [owner]: a, [target]: b }, attempts },
          );
        }
        out["sortedNow"] = { positions: { [owner]: a, [target]: b }, ordered, attempts };
      }
      return out;
    },
    describe: (b) =>
      b["remove"] === true
        ? `removed LOOT rule ${String(b["name"])} ${String(b["type"])} ${String(b["reference"])}`
        : `LOOT rule: ${String(b["name"])} ${String(b["type"])} ${String(b["reference"])}`,
  },

  /**
   * LOOT userlist as Vortex holds it: every plugin entry (group, after,
   * requires, incompatible) and the user's groups. `name?` narrows to rules
   * that mention that plugin, on either side.
   */
  "plugins.rules": {
    mutates: false,
    run: async (api, body) => {
      const ul = (api.getState() as { userlist?: { plugins?: Array<Record<string, unknown>>; groups?: Array<Record<string, unknown>> } })
        .userlist;
      const names = (v: unknown): string[] =>
        (Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? r : String((r as { name?: unknown })?.name ?? "")));
      const plugins = (ul?.plugins ?? []).map((p) => ({
        name: String(p["name"] ?? ""),
        ...(p["group"] !== undefined ? { group: String(p["group"]) } : {}),
        after: names(p["after"]),
        requires: names(p["req"]),
        incompatible: names(p["inc"]),
      }));
      // `name` or `names: [...]`: rules that mention any of them, on either side.
      const want = [
        ...(str(body["name"]) !== undefined ? [str(body["name"])!] : []),
        ...(Array.isArray(body["names"]) ? (body["names"] as unknown[]).filter((x): x is string => typeof x === "string") : []),
      ].map(toPluginId);
      const mentions = (p: (typeof plugins)[number]): boolean =>
        want.length === 0 || [p.name, ...p.after, ...p.requires, ...p.incompatible].some((n) => want.includes(toPluginId(n)));
      return {
        autoSort: readsAutoSort(api.getState()),
        plugins: plugins.filter(mentions),
        groups: (ul?.groups ?? []).map((g) => ({ name: String(g["name"] ?? ""), after: names(g["after"]) })),
      };
    },
  },

  /** Puts a plugin in a LOOT group (userlist), read back. The group must exist (LOOT's masterlist or the user's). */
  "plugins.setGroup": {
    mutates: true,
    restorePoint: true,
    run: async (api, body) => {
      const name = need(body, "name");
      const group = need(body, "group");
      const { applyUserlist } = await import("../installer/applyUserlist");
      const r = applyUserlist({ api, userlist: { plugins: [{ name, group }], groups: [] } });
      const now = ((api.getState() as { userlist?: { plugins?: Array<Record<string, unknown>> } }).userlist?.plugins ?? []).find(
        (p) => typeof p["name"] === "string" && toPluginId(p["name"] as string) === toPluginId(name),
      )?.["group"];
      if (now !== group) {
        throw new ControlError("plugin-group-unverified", r.skipped[0]?.reason ?? `LOOT's userlist shows group ${String(now)} for ${name}.`, 500, {
          skipped: r.skipped,
        });
      }
      return { name, group, verified: { group: now } };
    },
    describe: (b) => `put ${String(b["name"])} in LOOT group ${String(b["group"])}`,
  },

  /**
   * Runs LOOT's sort now (the same event Vortex's Sort button fires) and
   * reports what moved.
   */
  "plugins.sort": {
    mutates: true,
    restorePoint: true,
    run: async (api) => {
      const before = new Map(readPluginList(api.getState()).map((p) => [p.name, p.loadOrder]));
      await new Promise<void>((resolve, reject) =>
        api.events.emit("autosort-plugins", true, (err: Error | null | undefined) => (err ? reject(err) : resolve())),
      );
      await waitForQuietPlugins(api);
      const moved = readPluginList(api.getState())
        .filter((p) => before.get(p.name) !== p.loadOrder)
        .map((p) => ({ name: p.name, from: before.get(p.name), to: p.loadOrder }));
      return { moved: moved.slice(0, 300), movedCount: moved.length, truncated: moved.length > 300 };
    },
    describe: (_b, r) => `ran LOOT sort (${String(r["movedCount"])} moved)`,
  },

  /** Vortex's plugin autosort on or off (`settings.plugins.autoSort`), read back. */
  "plugins.setAutoSort": {
    mutates: true,
    run: async (api, body) => {
      if (typeof body["enabled"] !== "boolean") throw new ControlError("bad-request", `"enabled" (boolean) is required.`);
      dispatchRaw(api, ACTION_SET_AUTOSORT_ENABLED, body["enabled"] as unknown as Record<string, unknown>);
      const now = readsAutoSort(api.getState());
      if (now !== body["enabled"]) {
        throw new ControlError("autosort-unverified", `Vortex reports autosort ${String(now)} after setting ${String(body["enabled"])}.`, 500);
      }
      return { autoSort: now, verified: { autoSort: now } };
    },
    describe: (b) => `turned plugin autosort ${b["enabled"] ? "on" : "off"}`,
  },

  "profile.switch": {
    mutates: true,
    run: async (api, body) => {
      const profileId = need(body, "profileId");
      const target = profiles(api)[profileId];
      if (target === undefined) throw new ControlError("bad-profile", `No profile ${profileId}.`, 404);
      // A switch deploys (Vortex's auto-deploy), so the game must be closed.
      await guardClosed(api, target.gameId ?? activeGame(api), body);
      /**
       * Across games, a LOOT sort still running for the old game lands on the
       * new one (Fallout-collection, 2026-11-06: a Skyrim sort scrambled FO4's
       * plugins.txt). So: no sort running before the switch, none after it,
       * and the new game's order must equal its profile copy, which is what
       * Vortex syncs from on a switch. A stray sort's order is put back.
       */
      const crossGame = target.gameId !== undefined && target.gameId !== activeGame(api);
      const idle = (): Promise<SortIdleResult> =>
        waitForPluginSortIdle(() => api.getState(), { quietMs: PLUGIN_QUIET_MS, capMs: PLUGIN_SORT_CAP_MS });
      const before = crossGame ? await idle() : undefined;
      const expected = crossGame ? await readProfilePluginsTxt(target.gameId!, profileId) : undefined;
      await switchToProfile(api, profileId);
      noteGameActivation();
      const active = activeProfileId(api);
      if (active !== profileId) {
        throw new ControlError("switch-unverified", `Vortex reports profile ${active ?? "none"} active, not ${profileId}.`, 500);
      }
      let loadOrder: Record<string, unknown> | undefined;
      if (crossGame && expected !== undefined && expected.length > 0) {
        const after = await idle();
        const moved = checkPlugins(api, expected, true).outOfOrder;
        loadOrder = { sortWaitBeforeMs: before?.waitedMs ?? 0, sortWaitAfterMs: after.waitedMs, outOfOrder: moved };
        if (moved > 0) {
          ehLog("warn", "profile.switch.stray-order", { profileId, gameId: target.gameId, outOfOrder: moved, sawSort: after.sawSort });
          await VERBS["plugins.apply"]!.run(api, { order: expected });
          loadOrder["restoredFromProfileCopy"] = true;
        }
      }
      return {
        profileId,
        name: target.name,
        gameId: target.gameId,
        ...(loadOrder !== undefined ? { loadOrder } : {}),
        verified: { activeProfile: active, ...(loadOrder !== undefined ? { pluginOrder: "matches profile copy" } : {}) },
      };
    },
    describe: (_b, r) => `switched to profile ${String(r["name"] ?? r["profileId"])}`,
  },

  "game.setPath": {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      await guardClosed(api, gameId, body);
      await askOwner(api, {
        action: `move ${gameId} to another folder`,
        lines: [`From: ${gamePathOf(api, gameId) ?? "(unknown)"}`, `To: ${String(body["path"] ?? "")}`],
        consequence: "Vortex will manage the game in the new folder from now on.",
      });
      return setGamePath(api, gameId, body);
    },
    describe: (_b, r) => `set the ${String(r["gameId"])} folder to ${String(r["path"])}`,
  },

  /**
   * One install to another, in the only safe order: purge while still pointed
   * at the old folder, repoint, switch profile, deploy. Each step is checked
   * before the next; a failure names the step and the steps that completed.
   */
  "game.switchInstall": {
    mutates: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const profileId = need(body, "profileId");
      const target = profiles(api)[profileId];
      if (target === undefined || target.gameId !== gameId) {
        throw new ControlError("bad-profile", `Profile ${profileId} is not a ${gameId} profile.`, 409);
      }
      await guardClosed(api, gameId, body);
      await askOwner(api, {
        action: `switch ${gameId} to another install`,
        lines: [
          `Purge the mods from: ${gamePathOf(api, gameId) ?? "(unknown)"}`,
          `Point Vortex at: ${String(body["path"] ?? "")}`,
          `Switch to profile: ${target.name ?? profileId}, then deploy it`,
        ],
        consequence: "The current folder is left without mods until you switch back.",
      });
      const steps: string[] = [];
      const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        try {
          const out = await fn();
          steps.push(name);
          return out;
        } catch (err) {
          const e =
            err instanceof ControlError ? err : new ControlError("step-failed", String((err as Error)?.message ?? err), 500);
          throw new ControlError(e.code, `${name} failed after [${steps.join(" -> ") || "nothing"}]: ${e.message}`, e.status, {
            ...(e.details ?? {}),
            failedStep: name,
            completedSteps: [...steps],
          });
        }
      };
      await step("purge", () => purge(api, gameId));
      const moved = await step("setPath", () => setGamePath(api, gameId, body));
      await step("profile", async () => {
        await switchToProfile(api, profileId);
        noteGameActivation();
        if (activeProfileId(api) !== profileId) {
          throw new ControlError("switch-unverified", `Vortex reports profile ${activeProfileId(api) ?? "none"} active.`, 500);
        }
      });
      const deployed = await step("deploy", () => deploy(api, gameId));
      return {
        ...moved,
        profileId,
        steps,
        deployedFiles: deployed["deployedFiles"],
        verified: {
          path: moved["path"],
          store: moved["store"],
          activeProfile: profileId,
          deploymentNeeded: false,
          deployedFiles: deployed["deployedFiles"],
        },
      };
    },
    describe: (_b, r) => `switched ${String(r["gameId"])} to ${String(r["path"])}`,
  },

  /**
   * Installs into the active game, from Nexus (`nexus: {modId, fileId}`) or
   * from a download Vortex already has (`archiveId`). Without `choices`, a
   * FOMOD installer shows its dialog in Vortex and this waits for it; use
   * `async: true` and watch `vortex.openDialogs` to see that happen.
   */
  install: {
    mutates: true,
    dryRun: true,
    restorePoint: true,
    run: async (api, body) => {
      const gameId = activeGame(api);
      const choices = body["choices"] as VortexInstallerChoices | undefined;
      const unattended = body["unattended"] === true;
      const nexus = body["nexus"] as { modId?: unknown; fileId?: unknown } | undefined;
      let vortexModId!: string;
      const asCopy = str(body["asCopy"]);
      const picks = body["picks"] as FomodPick[] | undefined;
      if (picks !== undefined && !Array.isArray(picks)) throw new ControlError("bad-request", `"picks" must be an array of {group, options, step?}.`);
      if (picks !== undefined && (choices !== undefined || unattended)) {
        throw new ControlError("bad-request", `"picks" answers the live wizard; send it without "choices" and "unattended".`);
      }
      /**
       * A dry run downloads and looks, and installs nothing. Before 0.2.103
       * `dryRun` was ignored here, so every archive without a FOMOD really
       * installed and was enabled (Fallout-collection, 2026-10-31: a --dry
       * update check put in 7 Gecko ESLs, RobCo TD, SCOURGE patches...).
       */
      if (body["dryRun"] === true) {
        const archive = await downloadFor(api, gameId, body);
        const looked = await readInstaller(api, archivePathFor(api, gameId, archive), body["checkMasters"] === true);
        const existing = existingFor(api, gameId, archive);
        const notUsable = picks !== undefined ? await notUsableFor(api, gameId, archive, picks) : [];
        return {
          dryRun: true,
          installed: false,
          gameId,
          archiveId: archive,
          existing,
          needsChoices: asksQuestions(looked.description) && choices === undefined && picks === undefined && !unattended,
          ...(notUsable.length > 0 ? { notUsable } : {}),
          mastersChecked: looked.mastersChecked,
          installer: looked.description.kind === "fomod" ? publicDescription(looked.description) : looked.description,
        };
      }
      // A game just activated: Vortex's staging refresh is still to come and would flag this install's folder.
      await waitForActivationToSettle("install");
      const replaceModId = str(body["replaceModId"]);
      if (replaceModId !== undefined && body["ifExisting"] !== "replace") {
        throw new ControlError("bad-request", `"replaceModId" says which mod "ifExisting": "replace" replaces; send both.`);
      }
      if (body["ifExisting"] === "replace") {
        if (asCopy !== undefined) throw new ControlError("bad-request", `"asCopy" installs a second copy; it does not go with "ifExisting": "replace".`);
        // runVerb names the throwaway variant and answers Vortex "alongside" with it.
        const label = str(body[REPLACE_LABEL]) ?? `eh-replace-${Date.now().toString(36)}`;
        return installReplacing(api, { gameId, body, choices, unattended, picks, label, replaceModId });
      }
      /**
       * Nobody said how to answer a FOMOD (no choices, no picks, not
       * unattended) and nobody asked for the wizard (interactive): look at the
       * archive first, and refuse with its tree rather than open a wizard the
       * agent cannot see. Live, 2026-09-27: two wizards waited on the owner.
       */
      const mustLook = choices === undefined && picks === undefined && !unattended && body["interactive"] !== true;
      // Who was enabled before, so "enable": false can undo Vortex switching an older version off.
      const profileBefore = activeProfileId(api);
      const enabledBefore = profileBefore === undefined ? {} : { ...enabledMap(api, profileBefore) };
      const pluginsBefore = readEnabledState(api);
      let answered: Record<string, unknown> | undefined;
      let archiveId: string | undefined;
      try {
        if (nexus !== undefined) {
          if (typeof nexus.modId !== "number" || typeof nexus.fileId !== "number") {
            throw new ControlError("bad-request", `"nexus" needs numeric modId and fileId.`);
          }
          if (!unattended && asCopy === undefined && !mustLook) {
            // Attended: Vortex asks about anything already installed, and ifExisting answers it.
            const r = await withPicks(api, picks, () =>
              installNexusViaApi(api, {
                gameId,
                nexusModId: nexus.modId as number,
                nexusFileId: nexus.fileId as number,
                ...(choices !== undefined ? { choices } : {}),
                unattended,
              }),
            );
            ({ vortexModId } = r.result);
            answered = r.answered;
          } else {
            // Unattended or a copy: download first, so the silent-replace check below
            // sees the archive BEFORE Vortex decides anything about it.
            archiveId = await nexusDownloadOnly(api, gameId, nexus.modId, nexus.fileId);
            if (archiveId === undefined) {
              throw new ControlError("download-failed", `Vortex could not download ${nexus.modId}:${nexus.fileId}.`, 500);
            }
          }
        } else {
          archiveId = need(body, "archiveId");
        }
        if (archiveId !== undefined) {
          const collides = existingFor(api, gameId, archiveId);
          /**
           * ─── THE SILENT REPLACE ─────────────────────────────────────────────
           * Installing an archive whose mod is already in the pool (the same
           * archive, or one whose install name is already taken), unattended and
           * with different choices, is what Vortex's queryUserReplace calls a
           * DEPENDENCY reinstall: outside a collection session it picks
           * "replace" with no dialog at all (read in app.asar), and replace
           * swaps the mod in EVERY profile. Refused unless that is what the
           * caller asked for; `asCopy` is the way to get a second copy.
           */
          if (collides.length > 0 && unattended && asCopy === undefined && body["ifExisting"] !== "replace") {
            throw new ControlError(
              "would-replace-everywhere",
              `Mod ${collides.join(", ")} is already installed from this archive (or under its name). An unattended ` +
                `reinstall makes Vortex REPLACE it in every profile, silently. Send "asCopy": "<label>" to install a ` +
                `separate copy (no dialogs), drop "unattended" to be asked, or send "ifExisting": "replace" if replacing ` +
                `everywhere is the intent.`,
              409,
              { existing: collides, archiveId },
            );
          }
          if (mustLook) {
            const looked = await readInstaller(api, archivePathFor(api, gameId, archiveId), body["checkMasters"] === true);
            if (asksQuestions(looked.description)) {
              throw new ControlError(
                "needs-choices",
                `This mod has a FOMOD installer and nothing says how to answer it. Re-send with "archiveId": "${archiveId}" and ` +
                  `"picks" (answered live: [{group, options, step?}], names from details.installer), or "choices" + "unattended" ` +
                  `(Vortex's recorded format), or "interactive": true to let the wizard open (answer it with fomod.answer).`,
                409,
                { archiveId, installer: publicDescription(looked.description), mastersChecked: looked.mastersChecked },
              );
            }
          }
          const archive = archiveId;
          if (picks !== undefined) {
            const bad = await notUsableFor(api, gameId, archive, picks);
            if (bad.length > 0) {
              throw new ControlError(
                "pick-not-usable",
                `Nothing was installed: ${bad
                  .map((b) => `"${b.option}" in "${b.group}" is NotUsable on this setup${b.when !== undefined ? ` (${b.when})` : ""}`)
                  .join("; ")}. The wizard would refuse it. Pick another option, or install what it needs first.`,
                409,
                { archiveId: archive, notUsable: bad },
              );
            }
          }
          const r = await withPicks(api, picks, () =>
            asCopy !== undefined
              ? installFromCopy(api, gameId, archive, asCopy, choices, unattended)
              : installFromExistingDownload(api, {
                  gameId,
                  archiveId: archive,
                  ...(choices !== undefined ? { choices } : {}),
                  unattended,
                }),
          );
          ({ vortexModId } = r.result);
          answered = r.answered;
        }
      } catch (err) {
        const restoredEnabled = restoreEnabledBefore(api, gameId, profileBefore, enabledBefore);
        // Switching a mod back on can make Vortex tick its plugins; the ones that were off stay off.
        const pluginsKeptOff = restoredEnabled.length > 0 ? await keepPluginsOff(api, restoredEnabled, pluginsBefore) : [];
        if (restoredEnabled.length > 0) {
          ehLog("warn", "control.install.failed-restored-enabled", {
            restoredEnabled,
            pluginsKeptOff,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (err instanceof ControlError && restoredEnabled.length > 0) {
          throw new ControlError(err.code, `${err.message} Mods Vortex switched off for this install were switched back on.`, err.status, {
            ...err.details,
            restoredEnabled,
            ...(pluginsKeptOff.length > 0 ? { pluginsKeptOff } : {}),
          });
        }
        throw err;
      }
      const m = modPool(api, gameId)[vortexModId];
      if (m === undefined || m.state !== "installed") {
        throw new ControlError(
          "install-unverified",
          `Vortex finished the install, but mod ${vortexModId} is ${m === undefined ? "not in the pool" : `in state "${String(m.state)}"`}.`,
          500,
          { vortexModId },
        );
      }
      const enable = body["enable"] !== false;
      const profileId = activeProfileId(api);
      if (enable && profileId !== undefined) {
        api.store?.dispatch(actions.setModEnabled(profileId, vortexModId, true));
        if (enabledMap(api, profileId)[vortexModId]?.enabled !== true) {
          throw new ControlError("enable-unverified", `Mod ${vortexModId} installed, but Vortex did not enable it.`, 500, {
            vortexModId,
            installed: true,
          });
        }
      }
      /*
       * "enable": false has to undo Vortex's own "enable mods after install"
       * automation, which switched Meridia - Handheld Settings on in the
       * curator's profile (Skyrim-collection, 2026-10-12) while this reply
       * said enabled:false. Checked again after a beat in case the
       * automation lands after the install resolves; the reply is read back.
       */
      if (!enable && profileId !== undefined) {
        for (const waitMs of [0, 750]) {
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
          if (enabledMap(api, profileId)[vortexModId]?.enabled === true) {
            api.store?.dispatch(actions.setModEnabled(profileId, vortexModId, false));
          }
        }
        if (enabledMap(api, profileId)[vortexModId]?.enabled === true) {
          throw new ControlError("disable-unverified", `Mod ${vortexModId} installed, but Vortex kept it enabled.`, 500, {
            vortexModId,
            installed: true,
          });
        }
      }
      /*
       * Installing another file of a mod page "alongside" is Vortex's "Update
       * current profile": it switches the older version OFF here. With
       * "enable": false that leaves neither on (Skyrim-collection, 2026-10-18:
       * the disabled Steam Honed Metal switched the GOG one off). So a mod
       * this install turned off is turned back on.
       */
      const restoredEnabled = enable ? [] : restoreEnabledBefore(api, gameId, profileBefore, enabledBefore, vortexModId);
      if (restoredEnabled.length > 0) {
        ehLog("info", "control.install.restored-enabled", { vortexModId, restoredEnabled });
      }
      return {
        ...(restoredEnabled.length > 0 ? { restoredEnabled } : {}),
        gameId,
        vortexModId,
        name: modName(m),
        version: str(m.attributes?.["version"]),
        enabled: profileId !== undefined ? enabledMap(api, profileId)[vortexModId]?.enabled === true : enable,
        deployNeeded: true,
        ...(picks !== undefined ? { installer: answered ?? { note: "no FOMOD wizard opened; the picks were not needed" } } : {}),
        verified: { inPool: true, state: m.state, enabledIn: enable ? profileId : undefined },
      };
    },
    describe: (_b, r) =>
      r["dryRun"] === true ? `looked at download ${String(r["archiveId"])} (dry run, nothing installed)` : `installed ${String(r["name"] ?? r["vortexModId"])}`,
  },

  // Collection build + draft upload: no publish verb, ever (collectionVerbs.ts).
  ...COLLECTION_VERBS,
  // A whole collection install, through the install page's own session (collectionInstall.ts).
  ...COLLECTION_INSTALL_VERBS,
};
