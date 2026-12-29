import * as path from "path";
import { util, type types } from "@nexusmods/vortex-api";

import { registerCollectionIntercept } from "./core/installer/collectionIntercept";

import createExportModsAction from "./actions/exportModsAction";
import createCompareModsAction from "./actions/compareModsAction";
import { createComparePluginsAction } from "./actions/comparePluginsAction";
import { EventHorizonMainPage } from "./ui";
import { ehLog, getLogFilePath } from "./core/logging/ehLog";
import {
  probeInstallerApi,
  watchInstallCalls,
} from "./core/installer/probeInstallerApi";
import { probeNexusAccount } from "./core/installer/checkNexusAccount";
import { EXTENSION_VERSION } from "./ui/version";
import { claimSingleInstance, duplicateNotice } from "./core/singleInstance";

/**
 * Symbol id of the Event Horizon glyph inside our SVG sprite.
 * Must match the `<symbol id="...">` in `assets/icons/event-horizon.svg`.
 *
 * Vortex's <Icon name=...> component walks all installed icon sets and
 * resolves the first matching symbol id, so a unique-by-prefix name
 * (`event-horizon-logo`) avoids any collisions with the bundled
 * font-awesome / nucleo sets.
 */
const EH_SIDEBAR_ICON = "event-horizon-logo";

/**
 * Lazily install the monochrome SVG sprite used for the sidebar tab.
 * Called once on first context render — failure is non-fatal: we just
 * fall back to the default font-awesome glyph (`compare`) so the page
 * is still reachable even when the asset is missing.
 *
 * Resolves __dirname relative to the compiled extension entry point.
 * In production Vortex copies the extension folder verbatim, so the
 * sprite lives at `<extDir>/assets/icons/event-horizon.svg`.
 */
function installEventHorizonIconSet(): void {
  try {
    const setPath = path.join(
      __dirname,
      "..",
      "assets",
      "icons",
      "event-horizon.svg",
    );
    void util.installIconSet("event-horizon", setPath).catch((err: unknown) => {
      // Best-effort — never crash extension load over a missing icon.
      // eslint-disable-next-line no-console
      console.warn("[Event Horizon] failed to install icon set:", err);
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[Event Horizon] icon set install threw:", err);
  }
}

function init(context: types.IExtensionContext): boolean {
  // A second copy of Event Horizon (one installed by hand beside the one from
  // Nexus) registers nothing and says so; see singleInstance.
  const me = { version: EXTENSION_VERSION, folder: path.basename(path.dirname(__dirname)) };
  const claim = claimSingleInstance(globalThis as unknown as Record<string, unknown>, me);
  if (claim.kind === "duplicate") {
    ehLog("warn", "extension.duplicate-copy", { running: claim.running, notLoaded: me });
    context.once(() => {
      context.api.sendNotification?.({
        id: "event-horizon-duplicate-copy",
        type: "warning",
        title: "Event Horizon is installed twice",
        message: duplicateNotice(claim.running, me),
      });
    });
    return true;
  }

  const exportModsAction = createExportModsAction(context);
  const compareModsAction = createCompareModsAction(context);
  const comparePluginsAction = createComparePluginsAction(context);

  // Install our custom sidebar glyph BEFORE registering the main page —
  // the icon registry must contain the symbol id by the time Vortex
  // first resolves the sidebar tab.
  installEventHorizonIconSet();
  // Register the Event Horizon mainPage. Vortex renders this in its
  // sidebar under the "global" group (visible regardless of which
  // game profile is active). Phase 5.0 wires up the shell, nav,
  // animated logo, and placeholder pages; later slices fill in the
  // install / collections / build flows.
  // The `props` callback runs every time Vortex re-renders the main
  // page; we use it to inject the live `IExtensionApi` so our React
  // tree can call into Vortex (file pickers, dispatch, getState,
  // showDialog fallbacks, ...) without us hand-threading it everywhere.
  // First line of every session. Establishes that the extension loaded at all,
  // which build it is, and where the rest of the log is going.
  ehLog("info", "extension.init", {
    version: EXTENSION_VERSION,
    logFile: getLogFilePath(),
  });

  context.registerMainPage(
    EH_SIDEBAR_ICON,
    "Event Horizon",
    EventHorizonMainPage,
    {
      id: "event-horizon",
      group: "global",
      priority: 50,
      props: () => ({ api: context.api }),
    },
  );

  context.registerAction(
    "mod-icons",
    100,
    "show",
    {},
    "Export Mods To JSON",
    () => {
      void exportModsAction();
    },
  );

  context.registerAction(
    "mod-icons",
    101,
    "show",
    {},
    "Compare Current Mods With JSON",
    () => {
      void compareModsAction();
    },
  );

  context.registerAction(
    "gamebryo-plugin-icons",
    150,
    "show",
    {},
    "Compare Plugins With TXT",
    () => {
      void comparePluginsAction();
    },
  );

  /**
   * ─── THE BUILD DIALOG IS GONE, AND THAT IS THE FIX ────────────────────
   * There were two doors into the build, and every rule added since had to be
   * ported by hand into both. Twice nobody did:
   *
   *  - The missing-master gate guarded the page only, so this action shipped
   *    packages a user could not install (fixed by extracting `gateOnMasters`).
   *  - The bundled-archive resolver was two copies that had diverged (fixed by
   *    extracting `resolveBundles`).
   *
   * Four test files exist purely to police that divergence, and 83f10e0
   * already concluded the approach cannot hold: "a regex over source text can
   * only police the rules somebody remembered to enumerate." At deletion time
   * the action was still missing FIVE more — no ESL flags recorded
   * (`pluginLightFlags` had exactly one call site, the page), no preflight
   * refusal, no self-checks, no post-processed declarations, no mirror
   * payload. All silent: the output is a real `.ehcoll` through the same
   * `buildManifest` → `packageEhcoll` pipeline, byte-indistinguishable from a
   * correct one until somebody installs it.
   *
   * Its own header called it transitional scaffolding. One door now, so the
   * seventh divergence cannot be written.
   *
   * The INSTALL dialog followed on 2026-09-15 for the same reason: it had
   * grown none of the page's gates (the auto-deploy and auto-sort offers, the
   * deployment check, the game-folder clean-up, the installer question, the
   * "Hands off" warning), so every install from the toolbar skipped all of
   * them. Installs happen on the Install page only.
   */

  /**
   * Claim an Event Horizon collection archive before Vortex's own collections
   * installer sees it. Registered here rather than in `once` because the
   * installer list is consulted by priority, not by registration order, and
   * an installer that registers late has simply missed the installs that
   * happened first.
   *
   * A claimed archive opens in Event Horizon's install page and Vortex's own
   * install is cancelled. It cannot touch a normal collection — the test
   * demands Event Horizon's own manifest.json beside the collection.json.
   */
  registerCollectionIntercept(context);

  // Vortex's events are untyped and `start-install` is absent from the
  // published typings, so the only way to learn what the installer accepts is
  // to ask the running app. Deferred to `once` so every extension has
  // registered its handlers before we look.
  context.once(() => {
    probeInstallerApi(context.api);
    watchInstallCalls(context.api);
    // The curator's load order is undone by Vortex's own sort, silently;
    // this is the one thing that says so without opening Doctor.
    // Installs made on 0.2.156-0.2.158 recorded the curator's order split by
    // extension (repairPartitionedBaseline); put it back before the watcher reads it.
    void Promise.all([import("./core/doctor/repairPartitionedBaseline"), import("./core/paths/appDataPaths")])
      .then(([{ repairPartitionedReceipts }, { getVortexUserDataPath }]) => repairPartitionedReceipts(getVortexUserDataPath()))
      .catch(() => undefined)
      .then(() => import("./core/doctor/loadOrderWatcher"))
      .then(({ startLoadOrderWatcher }) => startLoadOrderWatcher(context.api));
    // Whether this account can download at all is the other thing the
    // typings cannot answer. Logged for the same reason: so a check that
    // never works is visible as that, rather than as silence.
    probeNexusAccount(context.api);
    // A collection download record whose file is gone makes Vortex delete every fresh download
    // of that revision and install the dead record instead (derryth_love, 0.2.161).
    void import("./core/installer/deadCollectionDownloads").then(({ watchDeadCollectionDownloads }) =>
      watchDeadCollectionDownloads(context.api),
    );
    // Collections installed from a Nexus collection page are checked for a
    // newer revision once Vortex has settled, and again on a game switch.
    void import("./ui/runtime/collectionUpdates").then(({ watchCollectionUpdates }) =>
      watchCollectionUpdates(context.api),
    );
    // A hand-installed copy is never updated by Vortex, silently; say so once
    // Vortex has fetched its extension list.
    void Promise.all([import("./ui/runtime/selfUpdateCheck"), import("./ui/version")]).then(
      ([{ watchSelfUpdate }, { EXTENSION_VERSION }]) => watchSelfUpdate(context.api, EXTENSION_VERSION),
    );
    // A plugins.txt rewritten outside Vortex (Fallout 4 AE's own load-order
    // manager wiped the owner's) is caught and offered back.
    void import("./core/doctor/pluginWipeGuard").then(({ startPluginWipeGuard }) => startPluginWipeGuard(context.api));
    // A start that never activated the profile (Vortex.exe --game <the active game>) loads no plugins and saves none.
    void import("./core/doctor/halfStartGuard").then(({ startHalfStartGuard }) => startHalfStartGuard(context.api));
    // A clean-folder purge with no deploy after it (Vortex restarted mid-purge, cloud_16493) is said once, with Deploy now.
    void import("./core/environment/purgeInterrupted").then(({ startPurgeInterruptedGuard }) =>
      startPurgeInterruptedGuard(context.api),
    );
    // The agents' control channel: only if the user turned it on. The
    // one-time offer waits for Vortex's own startup dialogs to settle.
    void import("./core/control/controlService").then(({ startControlChannelIfEnabled, showControlPromoOnce }) => {
      startControlChannelIfEnabled(context.api);
      setTimeout(() => void showControlPromoOnce(context.api).catch(() => undefined), 20000);
    });
  });

  return true;
}

export default init;
