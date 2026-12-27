/**
 * Undo the order EH 0.2.156-0.2.158 recorded for an install.
 *
 * Those builds judged masters by extension alone (mastersFirst), so a receipt
 * written by an install on them holds the curator's order with every .esp
 * moved below every .esm/.esl, header-flagged masters included. The Doctor
 * compares against that record and Restore writes it, so "unofficial fallout
 * 4 patch.esp" stayed below WorkshopFramework.esm even after the order code
 * was fixed (blondecoffeebandit, fresh Ivy install, 2026-12-27).
 *
 * The kept package still has the curator's real order. A receipt is rewritten
 * only when its record is EXACTLY that order split by extension: same names,
 * and the order the old code would have produced from the package. Anything
 * else is left alone.
 */
import { ehLog } from "../logging/ehLog";
import { isMasterByExtension } from "../installer/repinPluginOrder";
import type { InstallReceipt, ReceiptPluginEntry } from "../../types/installLedger";

const key = (name: string): string => name.trim().toLowerCase();

/** The repaired record, or undefined when this one is not the old split. */
export function unsplitBaseline(
  recorded: readonly ReceiptPluginEntry[],
  curatorNames: readonly string[],
): ReceiptPluginEntry[] | undefined {
  const seen = new Set<string>();
  const curator: string[] = [];
  for (const n of curatorNames) {
    if (seen.has(key(n))) continue;
    seen.add(key(n));
    curator.push(n);
  }
  if (curator.length !== recorded.length) return undefined;
  const split = [...curator.filter(isMasterByExtension), ...curator.filter((n) => !isMasterByExtension(n))];
  if (!split.every((n, i) => key(n) === key(recorded[i]!.name))) return undefined;
  if (curator.every((n, i) => key(n) === key(recorded[i]!.name))) return undefined;
  const byName = new Map(recorded.map((e) => [key(e.name), e] as const));
  return curator.map((n) => byName.get(key(n))!);
}

/** Every receipt whose kept package proves the record was split; rewritten in place. */
export async function repairPartitionedReceipts(appDataPath: string): Promise<number> {
  const [{ listReceipts, writeReceipt }, { readStoredPackage }, { readEhcoll }] = await Promise.all([
    import("../installLedger"),
    import("../installer/packageStore"),
    import("../manifest/readEhcoll"),
  ]);
  let repaired = 0;
  for (const receipt of await listReceipts(appDataPath)) {
    const recorded = receipt.rulesApplication?.baselinePluginOrder;
    if (recorded === undefined || recorded.length === 0) continue;
    try {
      const kept = await readStoredPackage(
        appDataPath,
        receipt.packageId,
        receipt.packageVersion,
        receipt.nexusCollection?.revisionNumber,
      );
      if (kept === undefined) continue;
      const { manifest } = await readEhcoll(kept.path);
      const fixed = unsplitBaseline(recorded, manifest.plugins.order.map((p) => p.name));
      if (fixed === undefined) continue;
      const next: InstallReceipt = {
        ...receipt,
        rulesApplication: { ...receipt.rulesApplication!, baselinePluginOrder: fixed },
      };
      await writeReceipt(appDataPath, next);
      repaired++;
      ehLog("info", "ledger.baseline-unsplit", { packageId: receipt.packageId, packageVersion: receipt.packageVersion, plugins: fixed.length });
    } catch (err) {
      ehLog("warn", "ledger.baseline-unsplit.fail", { packageId: receipt.packageId, err });
    }
  }
  return repaired;
}
