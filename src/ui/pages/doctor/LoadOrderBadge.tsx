/**
 * One line of load-order state for a receipt row on the Home page: matches,
 * or how far off, with the fix beside it.
 *
 * Home lists every receipt on the machine, and Vortex holds ONE order — the
 * active game's active profile. So the badge first asks whether this
 * receipt's order is the one to judge at all, and says why not when it is
 * not: another game, another profile, or superseded by a newer install into
 * the same profile. Only the order's owner gets a verdict and a Re-apply;
 * the heal writes into whatever order is active.
 *
 * The Re-apply refuses on the notification's grounds (`reapplyBlockedReason`):
 * not while an install writes, and not twice at once.
 *
 * Live: it re-reads when Vortex's plugin order, plugin list or active profile
 * changes, and when an install starts or stops — not only when the page
 * happens to re-render.
 */

import * as React from "react";

import { assessReceiptOrder, canReapply, curatorPluginsOff, type LoadOrderStatus } from "../../../core/doctor/loadOrderStatus";
import { reapplyBlockedReason, reapplyCuratorOrder } from "../../../core/doctor/loadOrderWatcher";
import { learnMasterFlags, masterFlagsPending } from "../../../core/installer/masterFlagCache";
import type { InstallReceipt } from "../../../types/installLedger";
import { Button, Pill, type PillIntent } from "../../components";
import { useToast } from "../../components/Toast";
import { useEHRuntime } from "../../runtime/useEHRuntime";
import { useApi } from "../../state";

type StateWatchApi = { onStateChange?: (path: string[], cb: () => void) => void };

const listeners = new Set<() => void>();
let watched = false;

/**
 * `api.onStateChange` has no unsubscribe, so the paths are registered once
 * per process and fanned out to whichever badges are mounted — throttled,
 * because LOOT's sort lands as a burst of loadOrder changes.
 */
export function watchLoadOrderState(api: StateWatchApi, fn: () => void): () => void {
  listeners.add(fn);
  if (!watched && typeof api.onStateChange === "function") {
    watched = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = (): void => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        for (const l of listeners) l();
      }, 500);
    };
    api.onStateChange(["loadOrder"], fire);
    api.onStateChange(["session", "plugins", "pluginList"], fire);
    api.onStateChange(["settings", "profiles", "activeProfileId"], fire);
  }
  return (): void => {
    listeners.delete(fn);
  };
}

/** What the pill says, or nothing at all when there is nothing to say. */
export function badgePill(status: LoadOrderStatus): { intent: PillIntent; text: string; title: string } | undefined {
  switch (status.kind) {
    case "no-baseline":
    case "not-applied":
    case "not-applicable":
      return undefined;
    case "not-active-game":
      return { intent: "neutral", text: "not the active game", title: `Installed for ${status.gameId}; switch Vortex to it to check the load order.` };
    case "other-profile":
      return { intent: "neutral", text: `installed in profile ${status.profileName}`, title: "The order you are on belongs to another profile." };
    case "superseded":
      return { intent: "neutral", text: `superseded by ${status.by}`, title: "A newer collection installed into this profile owns its load order." };
    case "matches":
      return { intent: "success", text: "load order ok", title: "The collection's plugins load in the curator's order" };
    case "plugins-off":
      // Not drift, and not the sort's doing: the order holds.
      return {
        intent: "warning",
        text: curatorPluginsOff(status.missing.length),
        title: "Plugins the curator enabled are off or not installed here; the order itself matches.",
      };
    case "drifted":
      return {
        intent: "danger",
        text: `load order: ${status.drift.misordered.length.toLocaleString()} moved`,
        title: "Vortex's sort replaced the curator's order for these plugins",
      };
    default: {
      const exhaustive: never = status;
      void exhaustive;
      return undefined;
    }
  }
}

export function LoadOrderBadge(props: { receipt: InstallReceipt; receipts: readonly InstallReceipt[] }): JSX.Element | null {
  const api = useApi();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const [tick, setTick] = React.useState(0);
  // Re-renders when an install starts or stops, so the refusal below is current.
  useEHRuntime();
  /**
   * No verdict before the header master flags are read. Unread, every .esp
   * counts as a possible master, so an .esl Vortex lifted above them read as
   * "2 moved" from every Vortex start until a Doctor pass happened to read
   * them (Ivy, neganexus + coffeeblack1977, 2026-12-28). A re-read only reads
   * plugins it has not seen at that path, so doing it on every change is cheap.
   */
  const [flagsRead, setFlagsRead] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    const relook = (): void => {
      void learnMasterFlags(api.getState())
        .catch(() => undefined)
        .then(() => {
          if (!live) return;
          setFlagsRead(true);
          setTick((t) => t + 1);
        });
    };
    relook();
    const stop = watchLoadOrderState(api as StateWatchApi, relook);
    return (): void => {
      live = false;
      stop();
    };
  }, [api]);
  const status = React.useMemo<LoadOrderStatus>(
    () => assessReceiptOrder({ receipt: props.receipt, receipts: props.receipts, state: api.getState() }),
    // `tick` re-reads after a state change or a re-apply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, props.receipt, props.receipts, tick],
  );

  // Waits for one read pass, not for every header: a file that cannot be read
  // stays unread, and the badge must not hide for good over it.
  const pill = flagsRead || !masterFlagsPending(api.getState()) ? badgePill(status) : undefined;
  if (pill === undefined) return null;
  const offerReapply = status.kind === "drifted" && canReapply(status);
  const blocked = busy ? undefined : reapplyBlockedReason();

  return (
    <span className="eh-row eh-row--sm eh-row--nowrap" onClick={(e): void => e.stopPropagation()} title={pill.title}>
      <Pill intent={pill.intent} plain>
        {pill.text}
      </Pill>
      {offerReapply && (
        <Button
          size="sm"
          intent="primary"
          busy={busy}
          disabled={blocked !== undefined}
          title={blocked ?? "Refills the collection's slots with the curator's order; every other plugin stays where it is. No sort runs."}
          onClick={(): void => {
            setBusy(true);
            void reapplyCuratorOrder(api, props.receipt)
              .then((o) => {
                toast({ intent: o.kind === "done" ? "success" : "warning", message: o.kind === "done" ? o.summary : o.kind === "blocked" ? o.reason : o.summary });
              })
              .catch((err) => toast({ intent: "danger", message: `Could not re-apply: ${err instanceof Error ? err.message : String(err)}` }))
              .finally(() => {
                setBusy(false);
                setTick((t) => t + 1);
              });
          }}
        >
          Re-apply
        </Button>
      )}
    </span>
  );
}
