/**
 * Install ledger — read/write/parse (Phase 3 slice 5b).
 *
 * The single source of truth for cross-release lineage. Every
 * successful install writes a receipt; every install of an existing
 * collection reads its receipt to populate `UserSideState.previousInstall`
 * and tag `UserSideState.installedMods[].eventHorizonInstall`.
 *
 *     <appData>/Vortex/event-horizon/installs/<package.id>.json
 *
 * One file per `package.id`, overwritten in-place on every successful
 * install. Re-installs of the same collection (any version) supersede
 * the previous receipt; multi-release history is intentionally NOT
 * tracked in v1 (the resolver only needs "the most recent install of
 * THIS collection").
 *
 * Spec: docs/business/INSTALL_LEDGER.md
 *
 * ─── DESIGN ────────────────────────────────────────────────────────────
 * Pure CRUD + schema validation. No Vortex API access, no business
 * logic — that lives in the userState builder (slice 5) and install
 * driver (slice 6).
 *
 * Three-tier API surface:
 *
 *   Pure helpers (no I/O):
 *     - `getReceiptPath(appDataPath, packageId)`
 *     - `parseReceipt(raw)`
 *     - `serializeReceipt(receipt)`
 *
 *   Async I/O wrappers:
 *     - `readReceipt(appDataPath, packageId)`  → undefined when missing
 *     - `writeReceipt(appDataPath, receipt)`   → atomic write
 *     - `deleteReceipt(appDataPath, packageId)`→ idempotent
 *     - `listReceipts(appDataPath)`            → walks the installs dir
 *
 * Atomic write: write to `<file>.tmp`, fsync, rename. Vortex extensions
 * have been reported to die mid-write under specific conditions
 * (forced shutdown, antivirus, etc.); a half-written receipt would be
 * worse than no receipt because the resolver would treat it as ground
 * truth and miss orphans / mis-tag installed mods.
 *
 * Schema validation: every detectable problem is collected into one
 * `InstallLedgerError` listing every issue. Same "no whack-a-mole"
 * pattern we use in `parseManifest` and `collectionConfig`. A corrupt
 * receipt is NEVER silently overwritten — we throw and let the action
 * handler decide. Silently regenerating the receipt would erase the
 * lineage data the user cared about, which is the failure mode this
 * project exists to prevent.
 * ──────────────────────────────────────────────────────────────────────
 */

import * as fsp from "fs/promises";
import * as path from "path";

import type {
  InstallReceipt,
  InstallReceiptGameVersion,
  InstallReceiptMod,
  InstallReceiptRetiredMod,
  InstallTargetMode,
  ModVerificationReceipt,
  GameIniApplicationReceipt,
  RulesApplicationReceipt,
  UserlistApplicationReceipt,
} from "../types/installLedger";
import { INSTALL_LEDGER_SCHEMA_VERSION } from "../types/installLedger";
import type { SupportedGameId } from "../types/ehcoll";
import { ehLog, beginOp } from "./logging/ehLog";
import { readNexusCollectionRevision } from "./nexus/collectionRevision";

// ===========================================================================
// Error type
// ===========================================================================

export class InstallLedgerError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(
      errors.length === 1
        ? errors[0]
        : `Install receipt invalid (${errors.length} problems):\n  - ${errors.join(
            "\n  - ",
          )}`,
    );
    this.name = "InstallLedgerError";
    this.errors = errors;
  }
}

// ===========================================================================
// Constants
// ===========================================================================

/**
 * Subdirectory under `<appData>/Vortex/` where receipts live. Public
 * because the action handler may want to surface the path to the user
 * (e.g. "your install history is at <path>").
 */
export const INSTALL_LEDGER_DIRNAME = path.join(
  "event-horizon",
  "installs",
);

const SUPPORTED_GAME_IDS: ReadonlySet<SupportedGameId> = new Set<SupportedGameId>([
  "skyrimse",
  "fallout3",
  "falloutnv",
  "fallout4",
  "starfield",
]);

const VALID_INSTALL_TARGET_MODES: ReadonlySet<InstallTargetMode> = new Set<InstallTargetMode>([
  "current-profile",
  "fresh-profile",
]);

// ===========================================================================
// Pure helpers
// ===========================================================================

/**
 * Build the absolute path to a given receipt file. Pure — no I/O.
 *
 * `appDataPath` is whatever Vortex's `util.getVortexPath('appData')`
 * resolves to. The packageId is validated here so a caller can't
 * accidentally pass a path-traversal string and write outside the
 * installs directory.
 */
export function getReceiptPath(appDataPath: string, packageId: string): string {
  if (typeof appDataPath !== "string" || appDataPath.length === 0) {
    throw new InstallLedgerError(["appDataPath cannot be empty."]);
  }
  if (!isUuid(packageId)) {
    throw new InstallLedgerError([
      `packageId must be a UUIDv4 string. Got ${JSON.stringify(packageId)}.`,
    ]);
  }
  return path.join(appDataPath, INSTALL_LEDGER_DIRNAME, `${packageId}.json`);
}

/**
 * Returns the absolute path to the installs directory itself. Useful
 * for `listReceipts` and for surfacing in UI ("show me my receipts").
 */
export function getInstallLedgerDir(appDataPath: string): string {
  return path.join(appDataPath, INSTALL_LEDGER_DIRNAME);
}

/**
 * Pure validator. Throws {@link InstallLedgerError} listing every
 * problem; returns a fully-typed receipt on success.
 *
 * Two tiers like `parseManifest`:
 *  - Errors abort the parse (missing/wrong-typed required fields,
 *    bad enum values, schemaVersion ≠ 1, malformed UUIDs).
 *  - Warnings would survive — there are none in v1 because receipts
 *    are always machine-written. If we ever support hand-edited
 *    receipts we'll add warnings here.
 */
export function parseReceipt(raw: string): InstallReceipt {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new InstallLedgerError([
      `Receipt is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InstallLedgerError(["Receipt root must be a JSON object."]);
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (obj.schemaVersion !== INSTALL_LEDGER_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schemaVersion ${JSON.stringify(obj.schemaVersion)}. ` +
        `Expected ${INSTALL_LEDGER_SCHEMA_VERSION}.`,
    );
  }

  const packageId = expectString(obj, "packageId", errors);
  if (packageId !== undefined && !isUuid(packageId)) {
    errors.push(
      `packageId must be a UUIDv4 string. Got ${JSON.stringify(packageId)}.`,
    );
  }

  const packageVersion = expectString(obj, "packageVersion", errors);
  if (packageVersion !== undefined && !isSemverLike(packageVersion)) {
    errors.push(
      `packageVersion must look like a semver string (e.g. "1.2.3"). Got ${JSON.stringify(packageVersion)}.`,
    );
  }

  const packageName = expectString(obj, "packageName", errors);

  const gameId = expectString(obj, "gameId", errors);
  if (gameId !== undefined && !SUPPORTED_GAME_IDS.has(gameId as SupportedGameId)) {
    errors.push(
      `gameId ${JSON.stringify(gameId)} is not a supported Event Horizon game id. ` +
        `Expected one of: ${Array.from(SUPPORTED_GAME_IDS).join(", ")}.`,
    );
  }

  const installedAt = expectString(obj, "installedAt", errors);
  if (installedAt !== undefined && !isIso8601(installedAt)) {
    errors.push(
      `installedAt must be an ISO-8601 UTC timestamp. Got ${JSON.stringify(installedAt)}.`,
    );
  }

  const vortexProfileId = expectString(obj, "vortexProfileId", errors);
  const vortexProfileName = expectString(obj, "vortexProfileName", errors);

  const installTargetMode = expectString(obj, "installTargetMode", errors);
  if (
    installTargetMode !== undefined &&
    !VALID_INSTALL_TARGET_MODES.has(installTargetMode as InstallTargetMode)
  ) {
    errors.push(
      `installTargetMode must be "current-profile" or "fresh-profile". Got ${JSON.stringify(
        installTargetMode,
      )}.`,
    );
  }

  let mods: InstallReceiptMod[] = [];
  if (!Array.isArray(obj.mods)) {
    errors.push("mods must be an array.");
  } else {
    mods = validateModEntries(obj.mods, errors);
  }

  // Optional additive fields. These are preserved through the
  // serialize ↔ parse roundtrip with light shape checks (object /
  // array) but without exhaustive field validation — the data is
  // already vetted at write time by the type system on the driver
  // side. Hand-edited receipts that put garbage here will round-
  // trip the garbage; the consumer code handles missing or weird
  // shapes gracefully (`(receipt.rulesApplication?.appliedRuleCount
  // ?? 0)` etc.).
  const rulesApplication = passthroughObject(
    obj.rulesApplication,
    "rulesApplication",
    errors,
  ) as RulesApplicationReceipt | undefined;
  const userlistApplication = passthroughObject(
    obj.userlistApplication,
    "userlistApplication",
    errors,
  ) as UserlistApplicationReceipt | undefined;
  const verifications = passthroughArray(
    obj.verifications,
    "verifications",
    errors,
  ) as ModVerificationReceipt[] | undefined;
  // Was missing, and `serializeReceipt` validates through this parser BEFORE
  // writing — so this field was not lost on read, it was destroyed on write
  // and never reached disk at all. `shouldApplyGameIni` then read a field that
  // could never be present, which turned "apply the curator's INI settings
  // once" into "apply them on every install and every update", silently
  // overwriting whatever the user had changed since.
  const gameIniApplication = passthroughObject(
    obj.gameIniApplication,
    "gameIniApplication",
    errors,
  ) as GameIniApplicationReceipt | undefined;

  if (errors.length > 0) {
    throw new InstallLedgerError(errors);
  }

  const out: InstallReceipt = {
    schemaVersion: INSTALL_LEDGER_SCHEMA_VERSION,
    packageId: packageId as string,
    packageVersion: packageVersion as string,
    packageName: packageName as string,
    gameId: gameId as SupportedGameId,
    installedAt: installedAt as string,
    vortexProfileId: vortexProfileId as string,
    vortexProfileName: vortexProfileName as string,
    installTargetMode: installTargetMode as InstallTargetMode,
    mods,
  };
  if (rulesApplication !== undefined) out.rulesApplication = rulesApplication;
  if (userlistApplication !== undefined)
    out.userlistApplication = userlistApplication;

  /**
   * Carried through, not validated field-by-field: both are records this tool
   * wrote about its own run, and dropping one silently is the failure mode
   * these two exist to prevent. An unknown shape is preserved as-is rather
   * than discarded — a receipt that quietly loses what a run did NOT do is
   * worse than one carrying a field it cannot fully parse.
   */
  if (Array.isArray(obj.finishingSkipped)) {
    out.finishingSkipped = obj.finishingSkipped.filter(
      (x: unknown): x is string => typeof x === "string",
    );
  }
  if (Array.isArray(obj.failedMods)) {
    out.failedMods = obj.failedMods.filter(
      (x: unknown): x is { compareKey: string; name: string; reason: string } =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as { compareKey?: unknown }).compareKey === "string" &&
        typeof (x as { name?: unknown }).name === "string" &&
        typeof (x as { reason?: unknown }).reason === "string",
    );
  }
  /**
   * Ticks this collection made, so the next revision can reverse exactly
   * those and nothing else. A malformed entry is dropped rather than
   * guessed at: the consequence of a wrong one is unticking a setting the
   * PLAYER chose, which is the thing the record exists to prevent (NS-2).
   */
  if (Array.isArray(obj.iniTweaks)) {
    out.iniTweaks = obj.iniTweaks.filter(
      (x: unknown): x is { compareKey: string; tweak: string } =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as { compareKey?: unknown }).compareKey === "string" &&
        (x as { compareKey: string }).compareKey.length > 0 &&
        typeof (x as { tweak?: unknown }).tweak === "string" &&
        (x as { tweak: string }).tweak.length > 0,
    );
  }
  /**
   * Mods an earlier revision installed and this one dropped. A malformed entry
   * is dropped, never guessed at: an entry here is permission to uninstall a
   * mod, so a wrong one could delete something that is not ours (NS-2).
   */
  if (Array.isArray(obj.retiredMods)) {
    out.retiredMods = obj.retiredMods.filter(
      (x: unknown): x is InstallReceiptRetiredMod => {
        const r = x as Partial<Record<keyof InstallReceiptRetiredMod, unknown>> | null;
        return (
          typeof r === "object" &&
          r !== null &&
          typeof r.vortexModId === "string" &&
          r.vortexModId.length > 0 &&
          typeof r.compareKey === "string" &&
          r.compareKey.length > 0 &&
          typeof r.name === "string" &&
          typeof r.retiredInVersion === "string" &&
          (r.installTime === undefined || typeof r.installTime === "string")
        );
      },
    );
  }
  if (Array.isArray(obj.playerModsCarried)) {
    out.playerModsCarried = obj.playerModsCarried.filter(
      (x: unknown): x is string => typeof x === "string" && x.length > 0,
    );
  }
  if (Array.isArray(obj.pluginFlagChanges)) {
    out.pluginFlagChanges = obj.pluginFlagChanges.filter(
      (x: unknown): x is { plugin: string; wasLight: boolean } =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as { plugin?: unknown }).plugin === "string" &&
        typeof (x as { wasLight?: unknown }).wasLight === "boolean",
    );
  }
  /**
   * ─── THE FIELD THAT DECIDES WHETHER A HEAL OVERWRITES THE USER ──────────
   * This parser is a WHITELIST: `out` is built field by field, so a member of
   * `InstallReceipt` with no branch here is destroyed — and because
   * `serializeReceipt` validates THROUGH this function, it is destroyed on the
   * way to disk, not on the way back. tsc cannot see it: the type says
   * optional, and absent is a legal value.
   *
   * `fomodReplayMode` shipped without one. `health.ts` reads it to decide
   * whether the Doctor says "some of these differences may be answers you
   * changed on purpose" before offering to reinstall — so with the field gone,
   * a supervised install's deliberate FOMOD choices were reverted by a heal
   * that never warned. Third time this exact shape has shipped
   * (`state.postProcessed`, `gameIniApplication`, now this), which is why
   * `receiptRoundTrip.test.ts` no longer enumerates fields by hand.
   *
   * Validated, not passed through: an unrecognised string here would reach
   * `choicesFor` and decide how a stranger's installer runs.
   */
  if (
    obj.fomodReplayMode === "supervised" ||
    obj.fomodReplayMode === "silent"
  ) {
    out.fomodReplayMode = obj.fomodReplayMode;
  }
  const nps = obj.nativePluginSummary as Record<string, unknown> | undefined;
  if (nps !== null && typeof nps === "object") {
    const num = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
    const loads = num(nps.loads), unverified = num(nps.unverified);
    const cannotLoad = num(nps.cannotLoad), unknown = num(nps.unknown);
    // All four or none: a partial count reads as a complete one.
    if (loads !== undefined && unverified !== undefined && cannotLoad !== undefined && unknown !== undefined) {
      const judged = nps.judgedFor as Record<string, unknown> | undefined;
      out.nativePluginSummary = {
        loads,
        unverified,
        cannotLoad,
        unknown,
        // Optional, and validated: a malformed value is dropped rather than
        // carried, because its only job is to say which game was judged.
        ...(judged !== null && typeof judged === "object" && typeof judged.version === "string"
          ? {
              judgedFor: {
                version: judged.version,
                ...(typeof judged.store === "string" ? { store: judged.store } : {}),
              },
            }
          : {}),
      };
    }
  }
  // Informational: a malformed value is dropped, never a refused receipt.
  const mismatched = obj.installedOnMismatchedVersion as Record<string, unknown> | undefined;
  if (
    mismatched !== null &&
    typeof mismatched === "object" &&
    typeof mismatched.required === "string" &&
    typeof mismatched.installed === "string"
  ) {
    out.installedOnMismatchedVersion = {
      required: mismatched.required,
      installed: mismatched.installed,
    };
  }
  if (verifications !== undefined) out.verifications = verifications;
  if (gameIniApplication !== undefined)
    out.gameIniApplication = gameIniApplication;
  /**
   * Which Nexus collection revision this install came from. Validated, and an
   * unusable value is dropped rather than refusing the receipt: it only decides
   * whether an update is offered, and a receipt the Doctor cannot read over it
   * would cost far more than a missed update check.
   */
  const nexusCollection = readNexusCollectionRevision(obj.nexusCollection);
  if (nexusCollection !== undefined) out.nexusCollection = nexusCollection;
  /**
   * The game version the release was built for. Dropped rather than refusing
   * the receipt when unusable, like `nexusCollection`: it only decides whether
   * Play checks the game's version before starting it.
   */
  const gameVersion = readGameVersionRequirement(obj.gameVersion);
  if (gameVersion !== undefined) out.gameVersion = gameVersion;
  return out;
}

function readGameVersionRequirement(raw: unknown): InstallReceiptGameVersion | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.required !== "string" || o.required.trim() === "" || o.required === "unknown") return undefined;
  if (o.policy !== "exact" && o.policy !== "minimum") return undefined;
  return { required: o.required, policy: o.policy };
}

/**
 * Lightweight passthrough validator. Returns the value when it's a
 * plain object (not array / null), undefined when missing, and
 * pushes a single error otherwise. Used for additive optional
 * fields where doing exhaustive sub-field validation would double
 * the size of the parser without catching anything the type system
 * doesn't already enforce on writes.
 */
function passthroughObject(
  value: unknown,
  key: string,
  errors: string[],
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${key} must be an object when present.`);
    return undefined;
  }
  return value as Record<string, unknown>;
}

function passthroughArray(
  value: unknown,
  key: string,
  errors: string[],
): unknown[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    errors.push(`${key} must be an array when present.`);
    return undefined;
  }
  return value;
}

/**
 * Pretty-printed, stable JSON serialization. Sorted keys at the top
 * level only — the runtime reads via `parseReceipt` so order is not
 * load-bearing for correctness, but stable output makes diffs sensible
 * when curators inspect the file.
 */
export function serializeReceipt(receipt: InstallReceipt): string {
  // Validate before writing so we never persist a malformed receipt.
  // Roundtrip via parse to take advantage of the same validator the
  // reader uses.
  const validated = parseReceipt(JSON.stringify(receipt));
  return `${JSON.stringify(validated, null, 2)}\n`;
}

// ===========================================================================
// Async I/O
// ===========================================================================

/**
 * Read the receipt for `packageId`. Returns `undefined` when the file
 * does not exist (the most common "no lineage" case). Other I/O
 * errors propagate; validation errors throw {@link InstallLedgerError}.
 */
export async function readReceipt(
  appDataPath: string,
  packageId: string,
): Promise<InstallReceipt | undefined> {
  const filePath = getReceiptPath(appDataPath, packageId);
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      ehLog("debug", "ledger.read-receipt.none", { packageId });
      return undefined;
    }
    ehLog("error", "ledger.read-receipt.io-fail", { packageId, err });
    throw err;
  }
  try {
    const receipt = parseReceipt(raw);
    ehLog("info", "ledger.read-receipt.ok", {
      packageId,
      mods: receipt.mods.length,
      installedAt: receipt.installedAt,
    });
    return receipt;
  } catch (err) {
    ehLog("error", "ledger.read-receipt.invalid", { packageId, err });
    throw err;
  }
}

/**
 * Write the receipt atomically. Ensures the installs directory
 * exists, writes to `<file>.tmp`, then renames in place. The temp
 * file is in the same directory (not the OS temp dir) so the rename
 * is guaranteed atomic at the filesystem level.
 *
 * Returns the absolute path the receipt was written to.
 */
export async function writeReceipt(
  appDataPath: string,
  receipt: InstallReceipt,
): Promise<{ path: string }> {
  const op = beginOp("ledger.write-receipt", {
    packageId: receipt.packageId,
    mods: receipt.mods.length,
  });
  const filePath = getReceiptPath(appDataPath, receipt.packageId);
  const dir = path.dirname(filePath);
  try {
    await fsp.mkdir(dir, { recursive: true });

    const json = serializeReceipt(receipt);
    const tmp = `${filePath}.tmp`;
    await fsp.writeFile(tmp, json, "utf8");
    // `fs.rename` on Windows replaces an existing destination atomically
    // for files on the same volume — guaranteed since we put the tmp
    // alongside the target.
    await fsp.rename(tmp, filePath);
    op.ok();
    return { path: filePath };
  } catch (err) {
    op.fail(err);
    throw err;
  }
}

/**
 * Idempotent delete. Returns `{ deleted: false }` if the receipt
 * didn't exist; never throws on absence.
 */
export async function deleteReceipt(
  appDataPath: string,
  packageId: string,
): Promise<{ deleted: boolean }> {
  const filePath = getReceiptPath(appDataPath, packageId);
  try {
    await fsp.unlink(filePath);
    ehLog("info", "ledger.delete-receipt.ok", { packageId });
    return { deleted: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      ehLog("debug", "ledger.delete-receipt.none", { packageId });
      return { deleted: false };
    }
    ehLog("error", "ledger.delete-receipt.fail", { packageId, err });
    throw err;
  }
}

/**
 * Walk the installs directory and parse every `<uuid>.json` file.
 * Skips files that don't match the receipt name pattern AND files
 * that fail to parse — the latter are logged via the optional
 * `onError` callback so the eventual UI can surface them as
 * "couldn't read N receipts," but they don't block the listing.
 *
 * Returns receipts in undefined order (the OS-level readdir order).
 * Callers that want a stable order should sort by
 * `installedAt`/`packageName` themselves.
 */
export async function listReceipts(
  appDataPath: string,
  onError?: (filename: string, err: Error) => void,
): Promise<InstallReceipt[]> {
  const op = beginOp("ledger.list");
  const dir = getInstallLedgerDir(appDataPath);
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      op.ok({ files: 0, receipts: 0, reason: "no-ledger-directory" });
      return [];
    }
    op.fail(err);
    throw err;
  }

  const receipts: InstallReceipt[] = [];
  let invalid = 0;
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".json")) continue;
    const stem = entry.slice(0, -".json".length);
    if (!isUuid(stem)) continue;

    const fullPath = path.join(dir, entry);
    try {
      const raw = await fsp.readFile(fullPath, "utf8");
      receipts.push(parseReceipt(raw));
    } catch (err) {
      invalid += 1;
      const error = err instanceof Error ? err : new Error(String(err));
      ehLog("warn", "ledger.list.receipt-invalid", { file: entry, err: error });
      if (onError) {
        onError(entry, error);
      }
      // Continue — one bad receipt does not invalidate the rest.
    }
  }
  op.ok({ files: entries.length, receipts: receipts.length, invalid });
  return receipts;
}

// ===========================================================================
// Internals
// ===========================================================================

function validateModEntries(
  raw: unknown[],
  errors: string[],
): InstallReceiptMod[] {
  const out: InstallReceiptMod[] = [];
  raw.forEach((value, idx) => {
    const where = `mods[${idx}]`;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${where} must be an object.`);
      return;
    }
    const entry = value as Record<string, unknown>;
    const localErrs: string[] = [];

    const vortexModId = expectString(entry, "vortexModId", `${where}.vortexModId`, localErrs);
    const compareKey = expectString(entry, "compareKey", `${where}.compareKey`, localErrs);
    const source = expectString(entry, "source", `${where}.source`, localErrs);
    if (source !== undefined && source !== "nexus" && source !== "external") {
      localErrs.push(
        `${where}.source must be "nexus" or "external". Got ${JSON.stringify(source)}.`,
      );
    }
    const name = expectString(entry, "name", `${where}.name`, localErrs);
    const installedAt = expectString(entry, "installedAt", `${where}.installedAt`, localErrs);
    if (installedAt !== undefined && !isIso8601(installedAt)) {
      localErrs.push(
        `${where}.installedAt must be an ISO-8601 UTC timestamp. Got ${JSON.stringify(installedAt)}.`,
      );
    }

    // OPTIONAL, and registered HERE on purpose. `serializeReceipt` validates
    // THROUGH this parser before writing, so a field the parser does not know
    // about is not merely dropped on read — it is destroyed on write and
    // never reaches disk at all. That is exactly how gameIniApplication was
    // lost; see the note beside it above.
    //
    // Optional because receipts written before this existed carry no hash,
    // and a "fast"-level install has no per-file sha256 to build one from.
    // Absent means "we do not know what this looked like" — which is a
    // different thing from "it has not changed", and must never be read as
    // the latter.
    const stagingSetHash =
      entry.stagingSetHash === undefined
        ? undefined
        : expectString(
            entry,
            "stagingSetHash",
            `${where}.stagingSetHash`,
            localErrs,
          );
    if (stagingSetHash !== undefined && !/^[0-9a-f]{64}$/.test(stagingSetHash)) {
      localErrs.push(
        `${where}.stagingSetHash must be 64 lowercase hex characters. ` +
          `Got ${JSON.stringify(stagingSetHash)}.`,
      );
    }

    // Which files that hash covered. Same shape, same optionality, and the
    // same meaning for absent: unknown. A receipt from before this existed
    // has a hash and no record of its file list, which is exactly the state
    // the drift check has always been in.
    const stagingSetPaths =
      entry.stagingSetPaths === undefined
        ? undefined
        : expectString(
            entry,
            "stagingSetPaths",
            `${where}.stagingSetPaths`,
            localErrs,
          );
    if (stagingSetPaths !== undefined && !/^[0-9a-f]{64}$/.test(stagingSetPaths)) {
      localErrs.push(
        `${where}.stagingSetPaths must be 64 lowercase hex characters. ` +
          `Got ${JSON.stringify(stagingSetPaths)}.`,
      );
    }

    if (localErrs.length > 0) {
      errors.push(...localErrs);
      return;
    }

    out.push({
      vortexModId: vortexModId as string,
      compareKey: compareKey as string,
      source: source as "nexus" | "external",
      name: name as string,
      installedAt: installedAt as string,
      ...(stagingSetHash !== undefined ? { stagingSetHash } : {}),
      ...(stagingSetPaths !== undefined ? { stagingSetPaths } : {}),
      // Only the two known values are carried through. Anything else — a
      // future value, a corrupted field — reads as ABSENT, which callers must
      // treat as "not proven ours" (NS-2). Never coerce it to "installed".
      ...(entry.ownership === "installed" || entry.ownership === "adopted"
        ? { ownership: entry.ownership }
        : {}),
      // The mod OUR copy displaced, so uninstall can switch the user's own
      // one back on. Parser branch registered with the writer, not after it:
      // this parser is a whitelist and `serializeReceipt` validates THROUGH
      // it, so a field with no branch here is destroyed on the way to disk.
      ...(typeof entry.displacedModId === "string" &&
      entry.displacedModId.length > 0
        ? { displacedModId: entry.displacedModId }
        : {}),
      // The hand-supplied archive that was not the collection's. Both hashes
      // or nothing: half of a comparison is not evidence, and a partial
      // record here would be read as "checked and fine" by everything
      // downstream. Same whitelist rule as above — no branch, no field.
      ...(readSuppliedArchive(entry.suppliedArchive) !== undefined
        ? { suppliedArchive: readSuppliedArchive(entry.suppliedArchive)! }
        : {}),
    });
  });
  return out;
}

/**
 * The recorded mismatch between the archive a player supplied and the one the
 * collection was built from.
 *
 * Both hashes must be present and well-formed, or the whole field is dropped:
 * "expected X, got nothing" says less than silence and reads like a bug in
 * the tool rather than a fact about the install.
 */
function readSuppliedArchive(
  raw: unknown,
): { expected: string; actual: string } | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const { expected, actual } = raw as { expected?: unknown; actual?: unknown };
  const ok = (v: unknown): v is string =>
    typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  return ok(expected) && ok(actual) ? { expected, actual } : undefined;
}

/**
 * Returns the value at `key` if it's a non-empty string, otherwise
 * pushes a descriptive error (using `displayPath`) and returns
 * undefined. `displayPath` defaults to `key` when not supplied — it
 * exists separately so nested validators can produce diagnostics like
 * `"mods[3].name"` while still doing a plain record lookup.
 */
function expectString(
  obj: Record<string, unknown>,
  key: string,
  displayPath: string,
  errors: string[],
): string | undefined;
function expectString(
  obj: Record<string, unknown>,
  key: string,
  errors: string[],
): string | undefined;
function expectString(
  obj: Record<string, unknown>,
  key: string,
  displayPathOrErrors: string | string[],
  maybeErrors?: string[],
): string | undefined {
  const displayPath =
    typeof displayPathOrErrors === "string" ? displayPathOrErrors : key;
  const errors =
    typeof displayPathOrErrors === "string"
      ? (maybeErrors as string[])
      : displayPathOrErrors;

  const value = obj[key];
  if (typeof value !== "string") {
    errors.push(`${displayPath} must be a string. Got ${JSON.stringify(value)}.`);
    return undefined;
  }
  if (value.length === 0) {
    errors.push(`${displayPath} must be a non-empty string.`);
    return undefined;
  }
  return value;
}

function isUuid(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function isSemverLike(value: string): boolean {
  // Tolerate optional `v` prefix and prerelease/build metadata.
  // We're not enforcing strict semver here — `manifest.package.version`
  // may have already been validated with a stricter rule when the
  // receipt was originally written. This is a structural sanity check.
  return /^v?\d+\.\d+\.\d+([.\-+].*)?$/i.test(value);
}

function isIso8601(value: string): boolean {
  // Loose ISO-8601 UTC check. Either:
  //   YYYY-MM-DDTHH:MM:SS(.sss)?Z
  //   YYYY-MM-DDTHH:MM:SS(.sss)?±HH:MM
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+\-]\d{2}:?\d{2})$/.test(
    value,
  );
}
