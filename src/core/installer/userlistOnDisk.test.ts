/**
 * alasdairn's PC, 2026-12-04: Vortex's userlist state was empty for minutes
 * after a start while userlist.yaml held his 42 "HS home after Lux" rules. The
 * re-pin reads the file then, so a Re-apply in that window keeps them.
 */
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { repinCuratorOrder } from "./repinPluginOrder";
import { parseUserlistPlugins, readUserlistPluginsFromDisk, unquoteScalar } from "./userlistOnDisk";
import { readPlayerRules, readUserPluginMasters } from "./userPluginMasters";

// What js-yaml's default dump writes for Vortex's userlist (2-space indent, block sequences).
const YAML = [
  "globals: []",
  "plugins:",
  "  - name: hsmarkarth - silver-blood inn.esp",
  "    after:",
  "      - Lux.esp",
  "      - Meridia - Lux Forward Fix.esp",
  "      - name: 'Lux - Embers XD patch.esp'",
  "        display: shown",
  "    group: Late",
  "  - name: \"Quoted: Name.esp\"",
  "    after: [A.esp, 'B, C.esp']",
  "    req:",
  "      - NotAnAfter.esp",
  "  - after:",
  "      - First.esp",
  "    name: Key Order.esp",
  "  - name: 'It''s Mine.esp'",
  "    group: Default",
  "groups:",
  "  - name: Late",
  "    after:",
  "      - default",
  "",
].join("\r\n");

describe("parseUserlistPlugins", () => {
  it("reads every plugin's name and after list, and nothing from groups or req", () => {
    expect(parseUserlistPlugins(YAML)).toEqual([
      {
        name: "hsmarkarth - silver-blood inn.esp",
        after: ["Lux.esp", "Meridia - Lux Forward Fix.esp", "Lux - Embers XD patch.esp"],
      },
      { name: "Quoted: Name.esp", after: ["A.esp", "B, C.esp"] },
      { name: "Key Order.esp", after: ["First.esp"] },
      { name: "It's Mine.esp", after: [] },
    ]);
  });

  it("an empty userlist is an empty list, and a shape it does not know is undefined", () => {
    expect(parseUserlistPlugins("globals: []\nplugins: []\ngroups: []\n")).toEqual([]);
    expect(parseUserlistPlugins("plugins:\n  something odd\n")).toBeUndefined();
  });

  it("unquotes the three scalar styles", () => {
    expect(unquoteScalar("Plain.esp")).toBe("Plain.esp");
    expect(unquoteScalar("'It''s.esp'")).toBe("It's.esp");
    expect(unquoteScalar('"Tab\\tName.esp"')).toBe("Tab\tName.esp");
  });
});

describe("the player's rules when Vortex's userlist state is empty", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eh-userlist-"));
    await fsp.mkdir(path.join(dir, "skyrimse"), { recursive: true });
    await fsp.writeFile(path.join(dir, "skyrimse", "userlist.yaml"), YAML, "utf8");
  });
  afterAll(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const curator = ["A.esp", "hsmarkarth - silver-blood inn.esp", "B.esp"];
  const emptyState = {
    settings: { profiles: { activeProfileId: "p1" } },
    persistent: { profiles: { p1: { gameId: "skyrimse" } } },
    session: { plugins: { pluginList: {} } },
    userlist: { plugins: [], groups: [] },
  };
  const disk = (gameId: string) => readUserlistPluginsFromDisk(gameId, dir);

  it("reads the file Vortex loads the state from", () => {
    expect(readPlayerRules(emptyState, curator, disk)["hsmarkarth - silver-blood inn.esp"]).toEqual([
      "Lux.esp",
      "Meridia - Lux Forward Fix.esp",
      "Lux - Embers XD patch.esp",
    ]);
  });

  it("so a Re-apply right after a Vortex start keeps the HS home below Lux", async () => {
    const rules = await readUserPluginMasters(emptyState, curator, disk);
    const current = ["A.esp", "B.esp", "Lux.esp", "hsmarkarth - silver-blood inn.esp"];
    expect(repinCuratorOrder(curator, current, rules)).toEqual(current);
    // Without the file, the state's empty list: the HS home goes back above Lux.
    const none = await readUserPluginMasters(emptyState, curator, () => undefined);
    const undone = repinCuratorOrder(curator, current, none);
    expect(undone.indexOf("hsmarkarth - silver-blood inn.esp")).toBeLessThan(undone.indexOf("Lux.esp"));
  });

  it("the state wins when it has rules: the file is only the fallback", () => {
    const state = { ...emptyState, userlist: { plugins: [{ name: "B.esp", after: ["Mine.esp"] }] } };
    expect(readPlayerRules(state, curator, disk)).toEqual({ "b.esp": ["Mine.esp"] });
  });
});
