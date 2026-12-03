/**
 * ──────────────────────────────────────────────────────────────────────
 * The player's LOOT rules when Vortex has not loaded them yet.
 *
 * Re-apply keeps the player's own "load after" rules (owner poll,
 * 2026-12-04), and reads them from Vortex's `state.userlist`. On alasdairn's
 * PC, 2026-12-04, that slice was EMPTY for at least three minutes after a
 * Vortex start (`plugins.rules` -> `plugins: [], groups: []`, the same call
 * listed groups before the restart) while `<Vortex>/<game>/userlist.yaml`
 * still held his 42 "HS home after Lux" rules. A Re-apply clicked in that
 * window would have seen no rules and undone the move they exist to keep.
 *
 * So when the state has no rules, the file Vortex loads them from is read
 * instead: `<Vortex userData>/<gameId>/userlist.yaml`, the path Vortex's
 * userlist persistor uses (its "userlist" mode), and the one a per-profile
 * userlist is swapped into on a profile switch.
 *
 * ─── WHY A SMALL READER, NOT js-yaml ───────────────────────────────────
 * This extension ships plain `tsc` output with no bundler, and a module
 * Vortex keeps inside its own bundle cannot be required from here (xml2js
 * failed exactly that way: see manifest/miniXml.ts). The file is what Vortex
 * writes with js-yaml's default dump, and only two things are read from it:
 * each plugin's `name` and its `after` list. Anything this reader does not
 * recognise ends the read with `undefined`, which the caller treats as "no
 * rules known", the same answer as before this existed.
 * ──────────────────────────────────────────────────────────────────────
 */
import * as fs from "fs";
import * as path from "path";

export type DiskUserlistPlugin = { name: string; after: string[] };

/** One YAML scalar as js-yaml dumps it: plain, 'single' ('' escapes) or "double" (backslash escapes). */
export function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  // A plain scalar ends at a comment.
  const hash = s.search(/\s#/);
  return (hash === -1 ? s : s.slice(0, hash)).trim();
}

/** A flow sequence of scalars, `[a, 'b, c', "d"]`. */
function flowItems(raw: string): string[] | undefined {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (const ch of s.slice(1, -1)) {
    if (quote !== undefined) {
      cur += ch;
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      if (cur.trim() !== "") out.push(unquoteScalar(cur));
      cur = "";
    } else cur += ch;
  }
  if (cur.trim() !== "") out.push(unquoteScalar(cur));
  return out;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * The `plugins` section of a LOOT userlist, names and `after` lists only.
 * `undefined` when the text is not the shape js-yaml writes for one.
 */
export function parseUserlistPlugins(text: string): DiskUserlistPlugin[] | undefined {
  const lines = text.split(/\r?\n/);
  const out: DiskUserlistPlugin[] = [];
  let inPlugins = false;
  let item: DiskUserlistPlugin | undefined;
  let itemKeyIndent = -1;
  /** Inside an `after:` block sequence: the indent of its `- ` lines, once seen. */
  let after: { keyIndent: number; dashIndent?: number } | undefined;

  const finish = (): void => {
    if (item !== undefined && item.name !== "") out.push(item);
    item = undefined;
    after = undefined;
  };

  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const ind = indentOf(line);
    const body = line.trimStart();

    if (ind === 0) {
      finish();
      const top = /^([A-Za-z_]+):\s*(.*)$/.exec(body);
      if (top === null) return undefined;
      inPlugins = top[1] === "plugins";
      if (inPlugins && top[2] !== "" && flowItems(top[2]!)?.length !== 0) return undefined;
      continue;
    }
    if (!inPlugins) continue;

    // Inside an after: block sequence.
    if (after !== undefined && ind > after.keyIndent) {
      if (body.startsWith("- ") && (after.dashIndent === undefined || ind === after.dashIndent)) {
        after.dashIndent = ind;
        const rest = body.slice(2);
        const kv = /^name:\s*(.+)$/.exec(rest);
        item!.after.push(unquoteScalar(kv !== null ? kv[1]! : rest));
      }
      // Deeper lines are an object entry's other keys (display, condition): ignored.
      continue;
    }
    after = undefined;

    // A new plugin entry: "- key: value" at the sequence's indent. A deeper
    // "- " belongs to a key this reader skips (req, inc, msg, tag lists).
    if (body.startsWith("- ") && (item === undefined || ind === itemKeyIndent - 2)) {
      finish();
      item = { name: "", after: [] };
      itemKeyIndent = ind + 2;
      const kv = /^-\s+([A-Za-z_]+):\s*(.*)$/.exec(body);
      if (kv === null) return undefined;
      if (!applyKey(kv[1]!, kv[2]!, itemKeyIndent)) return undefined;
      continue;
    }
    if (item === undefined) return undefined;
    if (ind === itemKeyIndent) {
      const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(body);
      if (kv === null) return undefined;
      if (!applyKey(kv[1]!, kv[2]!, itemKeyIndent)) return undefined;
    }
    // Deeper lines belong to a key this reader does not need (req, inc, msg, ...).
  }
  finish();
  return out;

  function applyKey(k: string, v: string, keyIndent: number): boolean {
    if (k === "name") {
      item!.name = unquoteScalar(v);
      return true;
    }
    if (k === "after") {
      if (v.trim() === "") {
        after = { keyIndent };
        return true;
      }
      const flow = flowItems(v);
      if (flow === undefined) return false;
      item!.after.push(...flow);
      return true;
    }
    return true;
  }
}

/** `<Vortex userData>/<gameId>/userlist.yaml`, read and parsed; undefined when absent or unreadable. */
export function readUserlistPluginsFromDisk(
  gameId: string,
  userDataPath: string,
): DiskUserlistPlugin[] | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(userDataPath, gameId, "userlist.yaml"), "utf8");
  } catch {
    return undefined;
  }
  return parseUserlistPlugins(text);
}
