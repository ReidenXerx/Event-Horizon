/**
 * The install preview's side of versions of one mod (see
 * core/installer/variantGroups.ts): which versions start unpicked, and the
 * pick remembered when the install begins.
 */

import type { EhcollManifest } from "../../../types/ehcoll";
import { looksLikeWine } from "../../../core/proton/detect";
import {
  defaultVariantPicks,
  offByDefaultMods,
  offByDefaultSkips,
  picksFromSkipped,
  saveOptionalTicks,
  readVariantPicks,
  saveVariantPicks,
  storeGroupSkips,
  unpickedKeys,
  variantGroupsOf,
  type GameStore,
} from "../../../core/installer/variantGroups";
import { ehLog } from "../../../core/logging/ehLog";
import { detectHandheld } from "../../../core/environment/handheld";

/**
 * The versions a new preview leaves out: every member but the remembered
 * pick, else the low-end one on a Steam Deck / Proton install, else the first.
 * Store builds follow `store`: the player's store's build, and none at all
 * while the store is not known (the preview asks).
 */
export async function initialVariantSkips(
  manifest: Pick<EhcollManifest, "mods" | "package">,
  store?: GameStore,
): Promise<string[]> {
  const handheld = detectHandheld().handheld;
  // An optional mod for handhelds starts unticked anywhere else (owner poll, 2026-10-09).
  const handheldOnly = manifest.mods
    .filter((m) => m.state?.optional === true && m.state.optionalFor === "handheld" && m.state.variant === undefined)
    .map((m) => m.compareKey);
  // Off-by-default optionals start unticked unless the player ticked them last time (owner poll, 2026-11-30).
  const offMods = offByDefaultMods(manifest.mods);
  const skipsOff = await offByDefaultSkips(manifest.package.id, offMods);
  if (offMods.length > 0) {
    ehLog("info", "install.optional-off.preselected", { offByDefault: offMods.length, keptTicked: offMods.length - skipsOff.length });
  }
  const skipsForDevice = [...(handheld ? [] : handheldOnly), ...skipsOff];
  const groups = variantGroupsOf(manifest.mods);
  if (groups.size === 0) return skipsForDevice;
  const remembered = await readVariantPicks(manifest.package.id);
  const lowEnd = handheld || looksLikeWine();
  const picks = defaultVariantPicks(groups, remembered, lowEnd, store);
  ehLog("info", "install.variants.preselected", {
    picks: Object.fromEntries([...picks].map(([g, m]) => [g, m.label])),
    remembered: Object.fromEntries(remembered),
    lowEndHardware: lowEnd,
    store: store ?? "unknown",
  });
  return [...unpickedKeys(groups, picks), ...skipsForDevice];
}

/**
 * The preview's skipped list after the player says which store their game is
 * from: every store build re-decided for `store`, everything else untouched.
 */
export function skipsForStore(
  manifest: Pick<EhcollManifest, "mods">,
  skipped: readonly string[],
  store: GameStore,
): string[] {
  const { storeKeys, skipped: storeSkips } = storeGroupSkips(variantGroupsOf(manifest.mods), store);
  const others = skipped.filter((k) => !storeKeys.includes(k));
  return [...others, ...storeSkips].sort();
}

/** Remember what the player picked, for the next update. Never stops an install. */
export function rememberVariantPicks(
  manifest: Partial<Pick<EhcollManifest, "mods" | "package">> | undefined,
  skipped: readonly string[],
): void {
  if (manifest?.package?.id === undefined) return;
  void saveOptionalTicks(manifest.package.id, offByDefaultMods(manifest.mods ?? []), new Set(skipped));
  const groups = variantGroupsOf(manifest.mods ?? []);
  if (groups.size === 0) return;
  void saveVariantPicks(manifest.package.id, picksFromSkipped(groups, new Set(skipped)));
}
