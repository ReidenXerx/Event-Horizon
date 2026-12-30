/**
 * Give the curator back their order without throwing away LOOT's.
 *
 * ─── WHY THERE IS A THIRD STEP ──────────────────────────────────────────────
 * The install pins the curator's plugin order, then runs LOOT's sort on top.
 * The sort is there for a good reason: the user has plugins the curator never
 * had, and LOOT knows where those belong and whether any master ordering is
 * violated. But the sort does not know it is finishing someone else's work, so
 * it re-sorts everything — including the plugins the collection owns and whose
 * order the curator spent their evening getting right.
 *
 * Measured on a real 1,755-mod install: 686 of 1,600 plugins ended up in a
 * different relative order from the curator's. The package carried 501 LOOT
 * GROUP assignments and zero explicit ordering rules, so groups constrained
 * the sort only coarsely and LOOT was free to disagree about the rest. The pin
 * had run, the sort had run, and the curator's order was still not what
 * loaded.
 *
 * ─── THE MERGE RULE ─────────────────────────────────────────────────────────
 * Take LOOT's finished order. The SLOTS it gave to plugins the collection owns
 * are refilled, in sequence, with the curator's order. Every other plugin
 * stays exactly where LOOT put it.
 *
 * So the user's own plugins keep the positions LOOT chose — including relative
 * to the collection's, because their slots do not move — and the collection's
 * plugins recover the curator's relative order among themselves. Neither side
 * has to lose for the other to win, because the two claims are about different
 * things: LOOT is placing plugins the curator never saw, the curator is
 * ordering the ones they did.
 */

import { cachedMasterFlag } from "./masterFlagCache";

/** Case- and whitespace-insensitive, as plugin names are in this domain. */
const key = (name: string): string => name.trim().toLowerCase();

/**
 * Rebuild the load order so the collection's plugins hold the curator's
 * relative order while everything else keeps LOOT's placement.
 *
 * @param curatorOrder plugin names in the order the curator had them
 * @param actualOrder  plugin names as LOOT left them, the full list
 * @returns the merged order — same members as `actualOrder`, reordered
 */
/**
 * Distinct names, in order, first spelling wins.
 *
 * `owned` and `present` are Sets, so multiplicity is erased — and the merge
 * fills one slot per OWNED position from a queue built through those Sets. Give
 * it `[A, A, B]` against a curator order of `[B, A]` and there are three owned
 * slots but only two queue entries: the third read is `undefined`, falls back
 * to the slot's own name, and the result is `[B, A, B]` — one `A.esp` lost from
 * the load order and a second `B.esp` invented. Written back, that is a plugin
 * silently dropped and a name listed twice.
 *
 * `parsePluginsTxt` trims and drops blanks and comments but never dedupes, so a
 * hand-edited or MO2-migrated plugins.txt arrives here exactly as written.
 *
 * A merge that cannot prove it preserved membership should not approximate.
 * This makes the precondition true instead.
 */
function distinct(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const k = key(name);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

/** A master by its extension: .esm always, .esl on every game that has light plugins. */
export const isMasterByExtension = (name: string): boolean => /\.es[ml]$/i.test(name.trim());

/**
 * ─── THE ORDER THE GAME CAN ACTUALLY LOAD ──────────────────────────────────
 * The engine loads every master before every regular plugin, whatever
 * plugins.txt says, and Vortex applies the same rule to its load order when
 * it reads the list at startup. A curator's recorded order can still put a
 * master after a regular plugin: Ivy recorded "LightPockets.esl" after
 * "RobCoDynamicItemSorter.esp", an ESL-flagged .esp with no master flag.
 * Pinned as recorded, that order lasted until the player's next Vortex start,
 * which moved the .esl up again, and Doctor then reported the same two plugins
 * as DRIFTED after every relaunch (dalbert_88, 2026-12-27). Nothing had
 * moved in game.
 *
 * So the curator's order is read the way the game loads it: masters first,
 * each group keeping the curator's sequence. Stable and idempotent.
 *
 * A master is a .esm/.esl name, or a .esp whose header carries the master
 * flag. Only a .esp READ as not a master moves down: one whose header has not
 * been read (masterFlagCache) stays where the curator put it. Judging by
 * extension alone moved "unofficial fallout 4 patch.esp", a flagged master,
 * from Ivy's #4 to below WorkshopFramework.esm, and Workshop Framework then
 * reported its scripts overwritten (coffeeblack1977, 0.2.157, 2026-12-27).
 */
export function mastersFirst(names: readonly string[], isMasterFlagged: MasterFlagged = cachedMasterFlag): string[] {
  return mastersFirstBy(names, (n) => n, isMasterFlagged);
}

/** True: the header says master. False: read, not a master. Undefined: not read. */
export type MasterFlagged = (name: string) => boolean | undefined;

/** `mastersFirst` over entries that carry a plugin name. */
export function mastersFirstBy<T>(
  items: readonly T[],
  nameOf: (item: T) => string,
  isMasterFlagged: MasterFlagged = cachedMasterFlag,
): T[] {
  const first = (x: T): boolean => isMasterByExtension(nameOf(x)) || isMasterFlagged(nameOf(x)) !== false;
  return [...items.filter(first), ...items.filter((x) => !first(x))];
}

/**
 * The masters a recorded order lists after a regular plugin, in that order
 * (lowercased). The engine cannot load them there, so whoever writes the file
 * decides where they land among the masters: Vortex keeps them in place,
 * mastersFirst lifts them in sequence, and Fallout 4 rewriting plugins.txt at
 * a save load lifts them REVERSED. Ivy Rev 48 ends with four .esl files after
 * its regular plugins (LightPockets, FusionFramework, HotkeyHub,
 * DistributionManager); a player whose game rewrites the file saw "3 moved"
 * after every session, re-applied, and the game moved them again
 * (coffeeblack1977, 2026-12-30; Rev 47 with three of them: "2 moved").
 */
export function mastersListedLate(names: readonly string[], isMasterFlagged: MasterFlagged = cachedMasterFlag): string[] {
  const late: string[] = [];
  let regularSeen = false;
  for (const n of names) {
    const master = isMasterByExtension(n) || isMasterFlagged(n) !== false;
    if (!master) regularSeen = true;
    else if (regularSeen) late.push(n.trim().toLowerCase());
  }
  return late;
}

/**
 * What each plugin must load after, keyed by lowercased name: the masters of
 * the plugins the collection does NOT own, plus the player's own LOOT rules
 * ("load after") that involve one of those plugins.
 *
 * An entry for a plugin the collection DOES own lists only the player's
 * plugins it must follow (a player's rule "WCLI_Vault111.esp after The Labour
 * Exchange"). The collection's plugin still never moves; the player's plugin
 * moves above it. Rules between two of the collection's own plugins are not
 * listed: their order is the curator's.
 */
export type UserPluginMasters = Readonly<Record<string, readonly string[]>>;

/**
 * The collection plugins a player's own LOOT rule has moved, so the drift
 * check does not call them drift (owner poll, 2026-12-04: Re-apply honours
 * the player's rules, and a notice that asks for a Re-apply that would move
 * nothing is noise).
 *
 * A collection plugin with a rule naming one of the player's plugins, plus
 * the collection plugins that followed it down: those the curator put after
 * it that now load below the player's plugin it was ruled after (its patches,
 * carried by the re-pin and by LOOT alike). Lowercased names.
 *
 * Only a rule that MOVES something counts: one the curator's order would
 * break, so that refilling the collection's slots puts the plugin above the
 * player's plugin it is ruled after. A rule the curator's order already keeps
 * moves nothing. Counting it anyway froze every collection plugin the curator
 * placed after it (tersival, Ivy 1.0.72, 2026-12-15: "SensibleXC77Tweaks.esl
 * after KingGathCreations_FEV.esm", already 8 slots apart, kept 1,086 of 1,137
 * plugins where LOOT had sorted them, so Re-apply left 175 out of the curator's
 * order and the card said "matches").
 */
export function ruleMovedPlugins(
  recorded: readonly string[],
  current: readonly string[],
  playerRules: UserPluginMasters,
): Set<string> {
  const moved = new Set<string>();
  const baseline = mastersFirst(recorded);
  const owned = new Set(baseline.map(key));
  const curatorAt = new Map(baseline.map((n, i) => [key(n), i] as const));
  const at = new Map(current.map((n, i) => [key(n), i] as const));
  // Where the plain refill puts everything: the curator's order, no rules.
  let refilledAt: Map<string, number> | undefined;
  const refilled = (): Map<string, number> =>
    (refilledAt ??= new Map(repinCuratorOrder(baseline, current).map((n, i) => [key(n), i] as const)));
  for (const [plugin, targets] of Object.entries(playerRules)) {
    const c = key(plugin);
    if (!owned.has(c) || !at.has(c)) continue;
    const theirs = targets.map(key).filter((t) => !owned.has(t) && at.has(t));
    if (theirs.length === 0) continue;
    const slot = refilled().get(c) ?? -1;
    if (!theirs.some((t) => (refilled().get(t) ?? -1) > slot)) continue;
    moved.add(c);
    const below = Math.max(...theirs.map((t) => at.get(t)!));
    // Followed it down = sits below the player's plugin although a plugin the
    // curator put AFTER it still loads above. Without that, its place below
    // is the curator's own order, and freezing it hid real drift: one rule
    // on an early plugin left 58 of Ivy's 1,169 checked (coffeeblack1977,
    // Ivy 1.0.77, 2026-12-27).
    let lastAbove = -1;
    for (const d of owned) {
      const now = at.get(d);
      if (now !== undefined && now < below) lastAbove = Math.max(lastAbove, curatorAt.get(d)!);
    }
    for (const d of owned) {
      const ci = curatorAt.get(d)!;
      if (ci > curatorAt.get(c)! && ci < lastAbove && (at.get(d) ?? -1) > below) moved.add(d);
    }
  }
  return moved;
}

export function repinCuratorOrder(
  curatorOrder: readonly string[],
  actualOrder: readonly string[],
  userMasters?: UserPluginMasters,
): string[] {
  // Deduped, so slot count and queue length are the same number by
  // construction and the fallback below is provably unreachable. See distinct.
  const actual = distinct(actualOrder);
  /**
   * Collection plugins a player's own rule has already moved keep the slot
   * they are in, and are left out of the refill: refilling them first and
   * moving them after shifted every collection plugin between the two spots
   * by one, across the player's plugin (alasdairn's Lux). Same set the drift
   * check leaves out, so a Re-apply and the check agree.
   */
  const ruleMoved =
    userMasters === undefined ? new Set<string>() : ruleMovedPlugins(distinct(curatorOrder), actual, userMasters);
  // The order the game can load; see mastersFirst.
  const curator = mastersFirst(distinct(curatorOrder)).filter((n) => !ruleMoved.has(key(n)));
  const owned = new Set(curator.map(key));

  /**
   * The curator's sequence, narrowed to plugins that actually exist here.
   *
   * A plugin the curator had and the user does not must not consume a slot —
   * that would shift every later one and reintroduce the drift this exists to
   * remove.
   */
  const present = new Set(actual.map(key));
  const queue = curator.filter((n) => present.has(key(n)));

  const out: string[] = [];
  let next = 0;
  for (const name of actual) {
    if (owned.has(key(name))) {
      // A slot the collection owns. Fill it with the next curator plugin,
      // keeping the name spelled as it is on this machine — the merged list is
      // written back to Vortex, and a name it does not recognise is a name it
      // drops.
      // `queue.length` equals the number of owned slots exactly, because both
      // are |curator names that are also present|, counted over DISTINCT
      // names on each side. The fallback is unreachable and stays as a guard.
      const wanted = queue[next];
      next += 1;
      out.push(wanted ?? name);
    } else {
      out.push(name);
    }
  }
  return userMasters === undefined ? out : keepMastersAbove(out, owned, userMasters);
}

/**
 * ─── A USER'S PATCH MUST STILL LOAD AFTER ITS MASTER ────────────────────────
 * Refilling the collection's slots moves collection plugins, and LOOT placed
 * the user's plugins relative to where those USED to be. A user's patch for a
 * collection plugin sits one slot under it after the sort; if the curator's
 * order puts that plugin later among the collection's own, the refill carries
 * it past the patch. The patch then loads BEFORE its master, and the game
 * applies the master's records over the patch's, which silently undoes it.
 *
 * Measured 2026-09-25 on a tester's Ivy install: a one-record patch for
 * llamaCompanionHeatherv2.esp sorted to 310 with Heather at 309, and every
 * "Re-apply curator's order" put it at 290 with Heather at 291.
 *
 * So after the refill, each of the user's plugins that now sits above one of
 * its masters moves down to just below the last of them. Only the user's
 * plugins move: the collection's keep the curator's order, which is the whole
 * point of the re-pin. A plugin whose masters we could not read keeps LOOT's
 * slot, as before.
 *
 * ─── AND THE PLAYER'S OWN RULES HOLD TOO ────────────────────────────────────
 * The same refill undid a player's LOOT rule. Reported 2026-10-27 (Vex, Ivy):
 * a rule put WCLI_Vault111.esp after his own The Labour Exchange; Sort
 * honoured it, and "Re-apply curator's order" put WCLI back above it.
 *
 * Owner poll, 2026-12-04: Re-apply honours the player's LOOT rules. The
 * plugin a rule says loads AFTER moves down below the other one, whichever
 * side owns it, which is also what LOOT's Sort does with the same rule. The
 * first version (10-27) lifted the PLAYER's plugin up above the collection's
 * instead, to keep the curator's order whole; on alasdairn's PC (Meridia,
 * 2026-12-02) that meant "HS home after Lux" would drag Lux, a lighting mod
 * placed late on purpose, two thousand slots up. Sort and Re-apply also
 * disagreed, so each undid the other.
 *
 * A collection plugin that moves takes what depends on it along: its masters
 * are in the map too when a rule names it (readUserPluginMasters), so a
 * collection patch for it follows it down. Rules between two of the
 * collection's own plugins are not in the map: that order is the curator's.
 * A player with no rules of their own gets exactly the curator's order.
 */
function keepMastersAbove(
  order: readonly string[],
  _owned: ReadonlySet<string>,
  userMasters: UserPluginMasters,
): string[] {
  const out = [...order];
  const afterOf = (name: string): readonly string[] => userMasters[key(name)] ?? [];
  // Each move settles one plugin against one constraint; the cap stops a
  // CYCLE (A needs B, B needs A), which no order satisfies and the game
  // refuses anyway.
  for (let moves = 0; moves < out.length * 2; moves++) {
    const at = new Map(out.map((n, i) => [key(n), i] as const));
    const late = out.findIndex((name, i) => afterOf(name).some((m) => (at.get(key(m)) ?? -1) > i));
    if (late === -1) return out;
    const name = out[late]!;
    const lastMaster = Math.max(...afterOf(name).map((m) => at.get(key(m)) ?? -1));
    out.splice(late, 1);
    // The removal shifted the master up one, so its old index is now the
    // slot right below it.
    out.splice(lastMaster, 0, name);
  }
  return out;
}

/**
 * Did the merge actually change anything?
 *
 * Used to decide whether a second write is worth doing at all: re-pinning an
 * order that already matches costs a Vortex round trip and a plugins.txt
 * rewrite for nothing.
 */
export function orderDiffers(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (key(a[i]!) !== key(b[i]!)) return true;
  }
  return false;
}
