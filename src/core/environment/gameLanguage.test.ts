/**
 * The collection's required game language (owner, 2027-01-01: Ivy refuses a
 * non-English Fallout 4; an unreadable language warns and installs).
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { neededEventHorizon } from "../manifest/minEventHorizon";
import { buildPe } from "./fixtures.testutil";
import { runEnvironmentPreflight, type PreflightFacts } from "./preflight";

let tmp: string;
let game: string;
let iniDir: string;

const write = (full: string, content: string | Buffer = "x"): void => {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

const facts = (over: Partial<PreflightFacts> = {}): PreflightFacts => ({
  gameId: "fallout4",
  gameName: "Fallout 4",
  discoveredPath: game,
  store: "steam",
  executable: "Fallout4.exe",
  iniDir,
  iniFiles: ["Fallout4.ini", "Fallout4Prefs.ini", "Fallout4Custom.ini"],
  collectionIniKeys: new Set(),
  declared: new Set(),
  protectedRoots: [],
  syncedRoots: [],
  wine: false,
  requiredLanguage: "en",
  ...over,
});

const languageCheck = async (f: PreflightFacts) => {
  const report = await runEnvironmentPreflight(f, { scanFolder: false, context: "test" });
  return report.checks.find((c) => c.id === "game-language");
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eh-language-"));
  game = path.join(tmp, "Fallout 4");
  iniDir = path.join(tmp, "Documents", "My Games", "Fallout4");
  write(path.join(game, "Fallout4.exe"), buildPe({ imports: [] }));
  write(path.join(game, "Data", "Fallout4.esm"));
  write(path.join(game, "Fallout4_Default.ini"), "[General]\nsLanguage=en\n[Archive]\nbInvalidateOlderFiles=0\n");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the game-language check", () => {
  it("does not run for a collection that needs no language", async () => {
    expect(await languageCheck(facts({ requiredLanguage: undefined }))).toBeUndefined();
  });

  it("passes an English game, read from the game folder's _Default.ini when My Games says nothing", async () => {
    const c = await languageCheck(facts());
    expect(c?.status).toBe("ok");
    expect(c?.lines.join("\n")).toContain("Fallout4_Default.ini");
  });

  it("blocks a game whose Custom INI forces another language, and names that file", async () => {
    write(path.join(iniDir, "Fallout4.ini"), "[General]\nsLanguage=en\n");
    write(path.join(iniDir, "Fallout4Custom.ini"), "[General]\nsLanguage=de\n");
    const c = await languageCheck(facts());
    expect(c?.status).toBe("blocked");
    expect(c?.title).toContain('German ("de") by Fallout4Custom.ini');
    expect(c?.steps.join("\n")).toContain("Properties → General → Language");
    expect(c?.steps.join("\n")).toContain("sLanguage=en");
  });

  it("blocks on the main INI when there is no Custom INI, over an English _Default.ini", async () => {
    write(path.join(iniDir, "Fallout4.ini"), "[General]\nsLanguage=fr\n");
    const c = await languageCheck(facts());
    expect(c?.status).toBe("blocked");
    expect(c?.title).toContain("by Fallout4.ini");
  });

  it("skips an empty setting, and reads case and a byte-order mark leniently", async () => {
    write(path.join(iniDir, "Fallout4Custom.ini"), "[General]\nsLanguage=\n");
    write(path.join(iniDir, "Fallout4.ini"), "﻿[general]\nSLANGUAGE = EN \n");
    const c = await languageCheck(facts());
    expect(c?.status).toBe("ok");
    expect(c?.lines.join("\n")).toContain("Fallout4.ini");
  });

  it("warns and lets the install go on when no language can be read, with the voice files as evidence only", async () => {
    write(path.join(game, "Fallout4_Default.ini"), "[Archive]\nbInvalidateOlderFiles=0\n");
    write(path.join(game, "Data", "DLCCoast - Voices_de.ba2"));
    const c = await languageCheck(facts());
    expect(c?.status).toBe("warning");
    expect(c?.lines.join("\n")).toContain('German ("de")');
    expect(c?.lines.join("\n")).toContain("Fallout4Custom.ini");
  });

  it("asks players on an older Event Horizon to update", () => {
    const needed = neededEventHorizon({
      mods: [],
      game: { id: "fallout4", version: "1.11.191", versionPolicy: "minimum", requiredLanguage: "en" },
    } as never);
    expect(needed?.version).toBe("0.2.167");
  });
});
