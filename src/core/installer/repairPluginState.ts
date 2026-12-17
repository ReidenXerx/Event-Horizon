/**
 * ─── A REPAIR ASKS THE SAME QUESTION THE INSTALL DID ─────────────────────
 * Some FOMOD installers pick files by asking whether a plugin is ACTIVE.
 * The main install answers that with epochs (`installEpochs.ts`): those mods
 * go in after the plugins they ask about are switched on.
 *
 * The repair pass had no such step. cloud_16493, Ivy 1.0.64 (2026-11-19):
 * the repair reinstalled UAP, which left Deathclaw_nude.esp inactive, and six
 * seconds later reinstalled Immersive Deathclaws, whose installer picks its
 * UAP build only when Deathclaw_nude.esp is active. It landed the Plain build
 * again, failed verification again, and the curator was sent a report about
 * an archive that was byte-identical to theirs.
 *
 * So before a repair reinstalls such a mod, the plugins its installer reads
 * are switched on: only the ones the curator had enabled, because the
 * collection's own plugin state is the answer the curator's install saw.
 */
import type { EhcollManifest, EhcollMod } from "../../types/ehcoll";

/**
 * Names of the plugins to switch on before reinstalling `mod`, spelled as the
 * collection's plugin order spells them. Empty for a mod whose installer asks
 * about no plugin, which is almost every mod.
 */
export function pluginsToActivateBeforeRepair(
  manifest: Pick<EhcollManifest, "plugins">,
  mod: Pick<EhcollMod, "install"> | undefined,
): string[] {
  const reads = new Set(
    (mod?.install?.readsPluginState ?? []).map((n) => n.toLowerCase()),
  );
  if (reads.size === 0) return [];
  return manifest.plugins.order
    .filter((p) => p.enabled && reads.has(p.name.toLowerCase()))
    .map((p) => p.name);
}

/**
 * ─── A MOD THE RETRY RECOVERED GETS THE CURATOR'S PLUGIN STATE TOO ───────
 * The main pass sets every collection plugin to the curator's on/off in 7b0
 * (`applyPluginOrder`'s corrections step). The retry pass installs mods AFTER
 * that and only re-pinned their ORDER, carrying the flag Vortex gave them, and
 * Vortex leaves a mod with several plugins unticked. masonmcpoopiedoo, Ivy
 * Rev 42 (2026-12-16): after a run with stalled downloads, all 34
 * IvyWorld_*.esp of one bundled mod were off while the curator had every one
 * on, so every previs fix was off.
 *
 * Returns the recovered mods' plugins whose state differs from the curator's,
 * spelled as Vortex lists them. A plugin belongs to a recovered mod when Vortex
 * says so (its modId) or when the curator's staging copy of that mod holds it
 * at its root. Only plugins Vortex lists are returned: an enabled flag for a
 * plugin it has not found would invent an entry with no place in the order.
 */
export function recoveredPluginCorrections(
  manifest: Pick<EhcollManifest, "plugins">,
  recoveredMods: ReadonlyArray<Pick<EhcollMod, "state">>,
  recoveredVortexIds: ReadonlySet<string>,
  vortexPlugins: ReadonlyArray<{ name: string; enabled: boolean; isNative?: boolean; modId?: string }>,
): Array<{ name: string; enabled: boolean }> {
  const curator = new Map(manifest.plugins.order.map((p) => [p.name.toLowerCase(), p.enabled] as const));
  const shipped = new Set(recoveredPluginNames(recoveredMods));
  const out: Array<{ name: string; enabled: boolean }> = [];
  for (const p of vortexPlugins) {
    if (p.isNative === true) continue;
    const key = p.name.toLowerCase();
    const want = curator.get(key);
    if (want === undefined || want === p.enabled) continue;
    const ours = (p.modId !== undefined && recoveredVortexIds.has(p.modId)) || shipped.has(key);
    if (ours) out.push({ name: p.name, enabled: want });
  }
  return out;
}

/** Lower-cased names of the plugins at the root of these mods' staging copies. */
export function recoveredPluginNames(recoveredMods: ReadonlyArray<Pick<EhcollMod, "state">>): string[] {
  const names: string[] = [];
  for (const mod of recoveredMods) {
    for (const f of mod.state?.stagingFiles ?? []) {
      if (/[\/]/.test(f.path)) continue;
      if (/\.(esp|esm|esl)$/i.test(f.path)) names.push(f.path.toLowerCase());
    }
  }
  return names;
}
