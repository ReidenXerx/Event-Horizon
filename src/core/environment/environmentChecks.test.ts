/**
 * The verdicts, from facts. Each case is a tester's machine: a game never
 * "Managed" in Vortex, a game never started, a GOG DLL in a Steam install, a
 * game under Program Files. What matters as much as blocking those is NOT
 * blocking when a probe merely could not run.
 */
import { describe, expect, it } from "vitest";

import {
  blockingChecks,
  decideBinaryImports,
  decideGameFolder,
  decideGameManaged,
  decideIniLeftovers,
  decideLauncherRan,
  decideOwnedMasters,
  decideProtectedLocation,
  decideScreenSize,
  decideSyncedFolder,
  decideWinePrefix,
  describeBlockedChecks,
  protectedRootOf,
} from "./environmentChecks";
import type { FolderShare, WinePrefixProbe } from "../proton";
import type { GameFolderScan } from "./gameFolderScan";

const G = "Fallout 4";

describe("decideGameManaged", () => {
  const base = { gameName: G, discoveredPath: "E:/Games/Fallout 4", executable: "Fallout4.exe", dirExists: true, exeExists: true };

  it("blocks when Vortex has no folder for the game (never pressed Manage)", () => {
    const c = decideGameManaged({ ...base, discoveredPath: undefined, dirExists: false, exeExists: false });
    expect(c.status).toBe("blocked");
    expect(c.steps.join(" ")).toMatch(/Manage/);
  });

  it("blocks when the folder is gone or the executable is not in it", () => {
    expect(decideGameManaged({ ...base, dirExists: false, exeExists: false }).status).toBe("blocked");
    expect(decideGameManaged({ ...base, exeExists: false }).status).toBe("blocked");
  });

  it("does not block when the executable name cannot be determined", () => {
    expect(decideGameManaged({ ...base, executable: undefined, exeExists: false }).status).toBe("unknown");
  });

  it("passes a managed, installed game", () => {
    expect(decideGameManaged(base).status).toBe("ok");
  });
});

describe("protectedRootOf / decideProtectedLocation", () => {
  const roots = ["C:\\Program Files", "C:\\Program Files (x86)"];

  it("matches regardless of case and separator", () => {
    expect(protectedRootOf("c:/program files (x86)/Steam/steamapps/common/Fallout 4", roots)).toBe(
      "C:\\Program Files (x86)",
    );
    expect(protectedRootOf("C:\\Program Files\\Bethesda\\Fallout 4\\", roots)).toBe("C:\\Program Files");
  });

  it("does not treat a sibling with the same prefix as inside", () => {
    expect(protectedRootOf("C:\\Program Files Games\\Fallout 4", roots)).toBeUndefined();
    expect(protectedRootOf("E:\\SteamLibrary\\steamapps\\common\\Fallout 4", roots)).toBeUndefined();
  });

  it("blocks under Program Files, with store-specific steps", () => {
    const c = decideProtectedLocation({
      gameName: G,
      gameDir: "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4",
      protectedRoots: roots,
      wine: false,
      store: "steam",
    });
    expect(c.status).toBe("blocked");
    expect(c.steps[0]).toMatch(/Steam → Settings → Storage/);
  });

  it("never blocks under Wine, where Windows folder protection does not exist", () => {
    const c = decideProtectedLocation({
      gameName: G,
      gameDir: "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4",
      protectedRoots: roots,
      wine: true,
      store: "steam",
    });
    expect(c.status).toBe("ok");
  });

  it("ignores empty roots rather than matching everything", () => {
    expect(protectedRootOf("E:\\Games\\Fallout 4", ["", "  "])).toBeUndefined();
  });

  // Vortex links mod files into the game folder, and a link cannot cross drives: "D:\Games" was a dead end for a
  // player whose mods are on C:.
  it("sends the game to the drive Vortex's mods folder is on", () => {
    const c = decideProtectedLocation({
      gameName: G,
      gameDir: "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4",
      protectedRoots: roots,
      wine: false,
      store: "steam",
      stagingDir: "c:\\Users\\x\\AppData\\Roaming\\Vortex\\fallout4\\mods",
    });
    expect(c.steps[0]).toBe(
      "Steam → Settings → Storage: add a library in a folder such as C:\\SteamLibrary, select Fallout 4 and click Move. Keep it on C:, where your Vortex mods folder is: Vortex links mod files into the game folder, and a link cannot cross drives.",
    );
    expect(c.steps.join(" ")).not.toMatch(/D:\\/);
  });

  it("without the mods folder, says which drive to keep it on instead of guessing one", () => {
    const c = decideProtectedLocation({
      gameName: G,
      gameDir: "C:/Program Files/Bethesda/Fallout 4",
      protectedRoots: roots,
      wine: false,
      store: "epic",
    });
    expect(c.steps[0]).toMatch(/^Move or reinstall Fallout 4 to a normal folder — /);
    expect(c.steps[0]).toMatch(/Keep it on the drive your Vortex mods folder is on/);
    expect(c.steps.join(" ")).not.toMatch(/[A-Z]:\\/);
  });
});

describe("decideSyncedFolder", () => {
  const onedrive = { service: "OneDrive" as const, path: "C:\\Users\\x\\OneDrive" };
  const dropbox = { service: "Dropbox" as const, path: "D:\\Dropbox" };
  const base = { gameName: G, syncedRoots: [onedrive, dropbox], store: "gog", stagingDir: "C:\\Vortex\\fallout4" };

  // The tester's machine: Documents moved into OneDrive, and the game into Documents to get it out of Program Files.
  it("blocks a game inside OneDrive, naming the folder it syncs from", () => {
    const c = decideSyncedFolder({ ...base, gameDir: "c:/users/x/onedrive/Personal/My Games/Fallout 4" });
    expect(c.status).toBe("blocked");
    expect(c.title).toBe("Fallout 4 is inside your OneDrive folder.");
    expect(c.lines).toContain("OneDrive folder: C:\\Users\\x\\OneDrive");
    expect(c.steps[0]).toMatch(/^GOG Galaxy → Fallout 4 → Manage installation → Move, to a folder such as C:\\Games\. Keep it on C:/);
  });

  it("blocks a game inside Dropbox, and one that IS the synced folder", () => {
    expect(decideSyncedFolder({ ...base, gameDir: "D:\\Dropbox\\Games\\Fallout 4" }).title).toBe(
      "Fallout 4 is inside your Dropbox folder.",
    );
    expect(decideSyncedFolder({ ...base, gameDir: "D:\\Dropbox\\" }).status).toBe("blocked");
  });

  it("does not treat a sibling with the same prefix as inside", () => {
    expect(decideSyncedFolder({ ...base, gameDir: "C:\\Users\\x\\OneDriveBackup\\Fallout 4" }).status).toBe("ok");
    expect(decideSyncedFolder({ ...base, gameDir: "D:\\Dropbox Games\\Fallout 4" }).status).toBe("ok");
  });

  it("passes a game outside every synced folder, and says which ones it knows", () => {
    const c = decideSyncedFolder({ ...base, gameDir: "C:\\Games\\Fallout 4" });
    expect(c.status).toBe("ok");
    expect(c.lines).toEqual(["Folder: C:\\Games\\Fallout 4", "OneDrive folder: C:\\Users\\x\\OneDrive", "Dropbox folder: D:\\Dropbox"]);
    expect(decideSyncedFolder({ ...base, syncedRoots: [], gameDir: "C:\\Games\\Fallout 4" }).lines[1]).toBe(
      "This machine reports no OneDrive or Dropbox folder.",
    );
  });

  // An empty root normalises to "", and every network-share path starts with the separator that would follow it.
  it("ignores an empty root rather than matching everything", () => {
    for (const path of ["", " "]) {
      expect(decideSyncedFolder({ ...base, syncedRoots: [{ service: "OneDrive", path }], gameDir: "\\\\nas\\games\\Fallout 4" }).status).toBe(
        "ok",
      );
    }
  });
});

describe("decideOwnedMasters", () => {
  const S = "Skyrim Special Edition";
  // The tester's game: GOG's base product only, so the 4 free Creation Club plugins and none of the upgrade's.
  const recorded = ["ccBGSSSE001-Fish.esm", "ccBGSSSE002-ExoticArrows.esl", "ccBGSSSE003-Zombies.esl", "_ResourcePack.esl"];
  const base = { gameId: "skyrimse", gameName: S, store: "gog", recorded, dataDir: "C:\\Games\\Skyrim\\Data" };

  it("blocks when the Data folder lacks one, naming the missing files and the Anniversary Upgrade", () => {
    const c = decideOwnedMasters({ ...base, present: new Set(["skyrim.esm", "ccbgssse001-fish.esm"]) });
    expect(c.status).toBe("blocked");
    expect(c.title).toBe("Skyrim Special Edition is missing 3 of the 4 Creation Club files this collection needs.");
    expect(c.lines[0]).toBe("Missing: ccBGSSSE002-ExoticArrows.esl, ccBGSSSE003-Zombies.esl, _ResourcePack.esl.");
    expect(c.lines).toContain("Looked in: C:\\Games\\Skyrim\\Data");
    expect(c.steps[0]).toMatch(/Anniversary Upgrade\. GOG Galaxy → Skyrim Special Edition → Manage installation → Configure/);
  });

  it("matches file names regardless of case, and passes a game that has them all", () => {
    const c = decideOwnedMasters({ ...base, present: new Set(recorded.map((f) => f.toLowerCase())) });
    expect(c.status).toBe("ok");
    expect(c.title).toBe("Skyrim Special Edition has all 4 Creation Club files this collection needs.");
  });

  it("names the first twelve and counts the rest", () => {
    const many = Array.from({ length: 20 }, (_, i) => `ccABCSSE${String(i).padStart(3, "0")}-X.esl`);
    const c = decideOwnedMasters({ ...base, recorded: many, present: new Set() });
    expect(c.lines[0]).toMatch(/ccABCSSE011-X\.esl, and 8 more\.$/);
    expect(c.lines[0]).not.toMatch(/ccABCSSE012/);
  });

  it("gives Steam and Fallout 4 players their own way to get the files", () => {
    expect(decideOwnedMasters({ ...base, store: "steam", present: new Set() }).steps[0]).toMatch(
      /On Steam, buy the Skyrim Anniversary Upgrade\. Then start the game and download its content from the Creations menu\./,
    );
    const fo4 = decideOwnedMasters({ ...base, gameId: "fallout4", gameName: G, recorded: ["ccBGSFO4001-PipBoy(Black).esl"], present: new Set() });
    expect(fo4.status).toBe("blocked");
    expect(fo4.steps[0]).toMatch(/^Most Creation Club files come with the Anniversary Edition upgrade\. Install the Anniversary Edition upgrade from the store/);
    expect(fo4.steps[0]).toMatch(/Creations menu/);
    const fo4Steam = decideOwnedMasters({ ...base, gameId: "fallout4", gameName: G, store: "steam", recorded: ["ccBGSFO4001-PipBoy(Black).esl"], present: new Set() });
    expect(fo4Steam.steps[0]).toMatch(/On Steam, buy the Fallout 4 Anniversary Edition upgrade\./);
  });

  // therealkujokaos, 2026-12-06: 46 bare cc* names, and he could not tell which Creations to get.
  it("names the missing Creations by the titles the build recorded, one entry per Creation", () => {
    const fo4Recorded = ["ccBGSFO4044-HellfirePowerArmor.esl", "ccBGSFO4115-X02.esl", "ccFSVFO4007-Halloween.esl", "ccOTHERFO4-A.esl", "ccOTHERFO4-B.esl"];
    const titles = {
      "ccbgsfo4044-hellfirepowerarmor.esl": "Hellfire Power Armor",
      "ccbgsfo4115-x02.esl": "X-02 Power Armor",
      "ccotherfo4-a.esl": "Two-Plugin Creation",
      "ccotherfo4-b.esl": "Two-Plugin Creation",
    };
    const c = decideOwnedMasters({ ...base, gameId: "fallout4", gameName: G, recorded: fo4Recorded, titles, present: new Set(["ccfsvfo4007-halloween.esl"]) });
    expect(c.title).toBe(`${G} is missing 4 of the 5 Creation Club files this collection needs.`);
    expect(c.lines[0]).toBe("Missing Creations (3): Hellfire Power Armor, X-02 Power Armor, Two-Plugin Creation.");
    // A file the build had no title for still shows, by name.
    const partial = decideOwnedMasters({ ...base, gameId: "fallout4", gameName: G, recorded: fo4Recorded, titles, present: new Set() });
    expect(partial.lines[0]).toBe("Missing Creations (4): Hellfire Power Armor, X-02 Power Armor, ccFSVFO4007-Halloween.esl, Two-Plugin Creation.");
  });

  // An old package was never asked; refusing it on a check it predates would be the check's fault.
  it("never blocks a package built before the list existed, and says it did not check", () => {
    const c = decideOwnedMasters({ ...base, recorded: undefined, present: new Set() });
    expect(c.status).toBe("unknown");
    expect(c.title).toMatch(/built before Event Horizon recorded which Creation Club files it needs/);
  });

  it("passes a collection that needs none, and says unknown when the Data folder cannot be read", () => {
    expect(decideOwnedMasters({ ...base, recorded: [], present: undefined }).status).toBe("ok");
    expect(decideOwnedMasters({ ...base, recorded: [" "], present: new Set() }).status).toBe("ok");
    expect(decideOwnedMasters({ ...base, present: undefined }).status).toBe("unknown");
  });
});

describe("decideLauncherRan", () => {
  it("blocks when the launcher's Prefs file does not exist", () => {
    const c = decideLauncherRan({ gameName: G, prefsPath: "C:/Docs/My Games/Fallout4/Fallout4Prefs.ini", exists: false });
    expect(c.status).toBe("blocked");
    expect(c.lines[0]).toMatch(/Fallout4Prefs\.ini/);
  });

  it("is unknown, not blocked, when no layout is known", () => {
    expect(decideLauncherRan({ gameName: G, prefsPath: undefined, exists: false }).status).toBe("unknown");
  });

  it("passes when it exists", () => {
    expect(decideLauncherRan({ gameName: G, prefsPath: "x/Fallout4Prefs.ini", exists: true }).status).toBe("ok");
  });
});

describe("decideBinaryImports", () => {
  const finding = {
    exe: "Fallout4Launcher.exe",
    dll: "steam_api64.dll",
    missing: ["SteamInternal_CreateInterface"],
  };
  const started = ["f4se_loader.exe", "Fallout4.exe"];

  it("blocks when a store DLL lacks what the game executable Event Horizon starts imports", () => {
    const c = decideBinaryImports({
      gameName: G,
      checked: ["Fallout4.exe"],
      findings: [{ ...finding, exe: "Fallout4.exe", dllIsVanilla: true }],
      started,
    });
    expect(c.status).toBe("blocked");
    expect(c.lines[0]).toMatch(/SteamInternal_CreateInterface/);
    expect(c.steps.join(" ")).toMatch(/Verify integrity/);
  });

  // The Discord player, 2026-09-17: Simple Fallout 4 Downgrader moves Fallout4.exe and steam_api64.dll back and
  // leaves the next-gen launcher, which then cannot open. Play never starts the launcher.
  it("only warns when the program that cannot load its DLL is one Event Horizon never starts", () => {
    const c = decideBinaryImports({
      gameName: G,
      checked: ["Fallout4.exe", "Fallout4Launcher.exe", "f4se_loader.exe"],
      findings: [{ ...finding, missing: ["SteamInternal_CreateInterface", "SteamInternal_ContextInit"], dllIsVanilla: true }],
      started,
    });
    expect(c.status).toBe("warning");
    expect(c.title).toMatch(/Fallout4Launcher.exe cannot open with this steam_api64.dll, but Event Horizon does not start it/);
    expect(c.lines.join(" ")).toMatch(/Simple Fallout 4 Downgrader/);
    expect(c.steps.join(" ")).toMatch(/Do not swap DLLs/);
  });

  it("matches the started programs whatever their letter case", () => {
    const c = decideBinaryImports({
      gameName: G,
      checked: ["FALLOUT4.EXE"],
      findings: [{ ...finding, exe: "FALLOUT4.EXE", dllIsVanilla: true }],
      started,
    });
    expect(c.status).toBe("blocked");
  });

  it("only warns for a DLL the store did not install — a mod or tool may replace it", () => {
    const c = decideBinaryImports({ gameName: G, checked: ["Fallout4.exe"], findings: [{ ...finding, exe: "Fallout4.exe", dllIsVanilla: false }], started });
    expect(c.status).toBe("warning");
  });

  it("passes with no findings", () => {
    expect(decideBinaryImports({ gameName: G, checked: ["Fallout4.exe"], findings: [], started }).status).toBe("ok");
  });
});

const scan = (over: Partial<GameFolderScan["report"]>, deployedCount = 0): GameFolderScan => ({
  report: {
    vanilla: { kind: "known", source: "gog", detail: "list", files: 10 },
    counts: { deployed: 0, vanilla: 10, vortex: 0, declared: 0, creation: 0, tool: 0, "not-loaded": 0, volatile: 0, unmanaged: 0 },
    unmanaged: [],
    vanillaMissing: [],
    vanillaSizeMismatch: [],
    ...over,
  },
  manifests: [],
  deployedCount,
  unreadable: [],
  linkedDirs: [],
  creationSources: [],
  toolDlls: [],
});

describe("decideGameFolder", () => {
  it("never blocks — a dirty folder is cleaned at Install, not refused", () => {
    const c = decideGameFolder({
      gameName: G,
      scan: scan({ unmanaged: [{ path: "Data/F4SE/Plugins/old.dll", size: 1, mtimeMs: 0 }] }, 12),
    });
    expect(c.status).toBe("warning");
    expect(c.lines.join("\n")).toMatch(/Data\/F4SE — 1 file/);
    expect(c.lines.join("\n")).toMatch(/12 mod files deployed/);
  });

  it("warns, with the reason, when there is no store record", () => {
    const c = decideGameFolder({ gameName: G, scan: scan({ vanilla: { kind: "unknown", reason: "no record" } }) });
    expect(c.status).toBe("warning");
    expect(c.lines).toEqual(["no record"]);
  });

  it("passes a clean game", () => {
    expect(decideGameFolder({ gameName: G, scan: scan({}) }).status).toBe("ok");
  });

  it("does not call Vortex's own deployment an unclean game", () => {
    /**
     * A tester finished a 3,236-mod install and every later preview told him
     * "The Skyrim Special Edition folder is not a clean game" — about 540,730
     * files that were all Vortex's own, `unmanaged: 0`, nothing missing and
     * nothing altered. He reported it as a loop, correctly: no action of his
     * could clear a warning about a folder in the state this tool put it in.
     *
     * Informational, not a warning. It is still SHOWN, and it still says what
     * Install will do to those files, because that part was never the lie.
     */
    const c = decideGameFolder({ gameName: G, scan: scan({}, 540_730) });
    expect(c.status).toBe("info");
    expect(c.title).not.toMatch(/not a clean game/);
    expect(c.lines.join("\n")).toMatch(/540730 mod files deployed/);
    expect(c.steps.join("\n")).toMatch(/purges Vortex's deployment and moves the files above into a quarantine/);
    // Neither a blocker nor a warning: it must not reach the verdict lines.
    expect(blockingChecks([c])).toEqual([]);
  });

  it("still warns when a deployment sits beside something foreign", () => {
    // The severity drops ONLY when nothing foreign is there. One unmanaged
    // file and it is a warning again, deployment or not.
    const c = decideGameFolder({
      gameName: G,
      scan: scan({ unmanaged: [{ path: "Data/F4SE/Plugins/old.dll", size: 1, mtimeMs: 0 }] }, 540_730),
    });
    expect(c.status).toBe("warning");
  });

  it("still warns when the game's own files are missing or altered", () => {
    expect(
      decideGameFolder({ gameName: G, scan: scan({ vanillaMissing: ["Data/Skyrim.esm"] }, 12) }).status,
    ).toBe("warning");
    expect(
      decideGameFolder({
        gameName: G,
        scan: scan({ vanillaSizeMismatch: [{ path: "SkyrimSE.exe", expected: 1, actual: 2 }] }, 12),
      }).status,
    ).toBe("warning");
  });

  it("calls a differing executable a downgrade and never says to verify (moonstriker2514, 2026-12-12)", () => {
    const downgrade = [
      { path: "Data/Skyrim - Shaders.bsa", expected: 1, actual: 2 },
      { path: "SkyrimSE.exe", expected: 1, actual: 2 },
      { path: "SkyrimSELauncher.exe", expected: 1, actual: 2 },
    ];
    const c = decideGameFolder({ gameName: G, executable: "SkyrimSE.exe", scan: scan({ vanillaSizeMismatch: downgrade }, 12) });
    expect(c.status).toBe("info");
    expect(c.title).toMatch(/downgraded game/);
    expect(c.lines.join("\n")).toMatch(/3 game files differ/);
    expect(c.steps.join("\n")).toMatch(/Do not verify/);
    expect(c.steps.join("\n")).not.toMatch(/Verify integrity/);
    expect(blockingChecks([c])).toEqual([]);

    // Something foreign beside it: still a warning, still no Verify.
    const dirty = decideGameFolder({
      gameName: G,
      executable: "SkyrimSE.exe",
      scan: scan({ vanillaSizeMismatch: downgrade, vanillaMissing: ["Data/Skyrim.esm"] }, 12),
    });
    expect(dirty.status).toBe("warning");
    expect(dirty.steps.join("\n")).toMatch(/do not verify/);
    expect(dirty.steps.join("\n")).not.toMatch(/Verify integrity/);

    // An altered file that is not the executable: verify, as before.
    const altered = decideGameFolder({
      gameName: G,
      executable: "SkyrimSE.exe",
      scan: scan({ vanillaSizeMismatch: [{ path: "Data/Skyrim.esm", expected: 1, actual: 2 }] }, 12),
    });
    expect(altered.status).toBe("warning");
    expect(altered.steps.join("\n")).toMatch(/Verify integrity/);
  });
});

describe("describeBlockedChecks", () => {
  it("lists only blocked checks, each with its steps", () => {
    const checks = [
      decideLauncherRan({ gameName: G, prefsPath: "x/Fallout4Prefs.ini", exists: false }),
      decideGameManaged({ gameName: G, discoveredPath: "x", executable: "Fallout4.exe", dirExists: true, exeExists: true }),
    ];
    expect(blockingChecks(checks).map((c) => c.id)).toEqual(["launcher-ran"]);
    const text = describeBlockedChecks(checks);
    expect(text).toMatch(/never been started/);
    expect(text).toMatch(/What to do:/);
    expect(text).not.toMatch(/Vortex manages/);
  });
});

describe("checks that could not run say unknown, never ok", () => {
  it("Program Files: no roots reported", () => {
    expect(
      decideProtectedLocation({ gameName: G, gameDir: "C:/Program Files/x", protectedRoots: [], wine: false, store: "steam" }).status,
    ).toBe("unknown");
  });

  it("DLL imports: no executable could be read", () => {
    const c = decideBinaryImports({ gameName: G, checked: [], findings: [], started: ["f4se_loader.exe", "Fallout4.exe"], unreadable: ["Fallout4.exe"] });
    expect(c.status).toBe("unknown");
    expect(c.lines).toEqual(["Unreadable: Fallout4.exe"]);
  });
});

describe("decideLauncherRan — what wrote the file", () => {
  const base = { gameName: G, prefsPath: "C:/Docs/My Games/Fallout4/Fallout4Prefs.ini", exists: true };

  it("blocks when the file holds no launcher-written hardware settings", () => {
    const c = decideLauncherRan({ ...base, launcherWrote: false, hasLauncher: true, store: "steam" });
    expect(c.status).toBe("blocked");
    expect(c.title).toMatch(/not created by the game/);
    expect(c.steps[0]).toMatch(/from Steam/);
  });

  it("names the right place to start the game from, and does not ask for a launcher a game lacks", () => {
    const xbox = decideLauncherRan({ ...base, exists: false, hasLauncher: true, store: "xbox" });
    expect(xbox.steps[0]).toMatch(/from the Xbox app/);
    const starfield = decideLauncherRan({ ...base, gameName: "Starfield", exists: false, hasLauncher: false, store: "steam" });
    expect(starfield.steps[0]).toMatch(/wait for the main menu/);
    expect(starfield.steps[0]).not.toMatch(/launcher/);
  });

  it("passes when the launcher's contents cannot be judged", () => {
    expect(decideLauncherRan({ ...base, launcherWrote: undefined }).status).toBe("ok");
  });
});

describe("decideLauncherRan — under Wine", () => {
  const base = {
    gameName: G,
    prefsPath: "C:/users/steamuser/Documents/My Games/Fallout4/Fallout4Prefs.ini",
    exists: true,
    launcherWrote: false,
    hasLauncher: true,
    store: "gog",
    wine: true,
  };

  it("says the file was read in Vortex's prefix when the game's was not found, and names Heroic for a GOG game", () => {
    const c = decideLauncherRan(base);
    expect(c.status).toBe("blocked");
    expect(c.lines.join("\n")).toMatch(/the prefix Vortex runs in/);
    expect(c.steps[0]).toMatch(/from Heroic, or whichever launcher you play it with/);
  });

  it("names the launcher whose prefix it read, and does not point at Vortex's prefix", () => {
    const c = decideLauncherRan({ ...base, launcher: "heroic" });
    expect(c.steps[0]).toMatch(/once from Heroic — /);
    expect(c.lines.join("\n")).not.toMatch(/the prefix Vortex runs in/);
  });

  it("keeps GOG Galaxy's wording off Wine", () => {
    expect(decideLauncherRan({ ...base, wine: false }).steps[0]).toMatch(/from GOG Galaxy or its desktop shortcut/);
  });
});

describe("decideWinePrefix", () => {
  const HEROIC_PREFIX = "/home/deck/Games/Heroic/Prefixes/default/Fallout 4 GOTY";
  const VORTEX_PREFIX = "/home/deck/Vortex/pfx";
  const folder = (over: Partial<FolderShare> = {}): FolderShare => ({
    label: "the INI files",
    rel: "Documents/My Games/Fallout4",
    vortexDir: "C:\\users\\steamuser\\Documents\\My Games\\Fallout4",
    gameDir: "Z:\\home\\deck\\Games\\Heroic\\Prefixes\\default\\Fallout 4 GOTY\\pfx\\drive_c\\users\\steamuser\\Documents\\My Games\\Fallout4",
    vortexExists: true,
    gameExists: true,
    vortexLinuxPath: `${VORTEX_PREFIX}/drive_c/users/steamuser/Documents/My Games/Fallout4`,
    gameLinuxPath: `${HEROIC_PREFIX}/pfx/drive_c/users/steamuser/Documents/My Games/Fallout4`,
    state: "separate",
    detail: "a test file written into Vortex's copy did not appear in the game's",
    ...over,
  });
  const plugins = folder({
    label: "plugins.txt, the load order",
    rel: "AppData/Local/Fallout4",
    vortexLinuxPath: `${VORTEX_PREFIX}/drive_c/users/steamuser/AppData/Local/Fallout4`,
    gameLinuxPath: `${HEROIC_PREFIX}/pfx/drive_c/users/steamuser/AppData/Local/Fallout4`,
    gameExists: false,
    detail: "only Vortex's prefix has it",
  });
  const probe = (over: Partial<WinePrefixProbe> = {}): WinePrefixProbe => ({
    host: { unixRoot: "Z:\\", homes: ["/home/deck"], vortexPrefix: VORTEX_PREFIX },
    looked: [],
    candidates: [],
    game: {
      source: "heroic",
      detail: "/home/deck/.config/heroic/GamesConfig/1998527297.json → winePrefix",
      reached: "Z:\\home\\deck\\Games\\Heroic\\Prefixes\\default\\Fallout 4 GOTY",
      linuxPath: HEROIC_PREFIX,
      explicit: true,
      driveC: "Z:\\home\\deck\\Games\\Heroic\\Prefixes\\default\\Fallout 4 GOTY\\pfx\\drive_c",
    },
    vortexUserDir: "C:\\users\\steamuser",
    gameUserDir: "Z:\\home\\deck\\Games\\Heroic\\Prefixes\\default\\Fallout 4 GOTY\\pfx\\drive_c\\users\\steamuser",
    gameStarted: true,
    folders: [folder(), plugins],
    ...over,
  });

  it("blocks the tester's case, naming both prefixes and each folder that is not shared", () => {
    const c = decideWinePrefix({ gameName: G, probe: probe() });
    expect(c.status).toBe("blocked");
    expect(c.lines.slice(0, 2)).toEqual([
      `Fallout 4 runs in the prefix Heroic keeps for it: ${HEROIC_PREFIX} (/home/deck/.config/heroic/GamesConfig/1998527297.json → winePrefix).`,
      `Vortex runs in the prefix ${VORTEX_PREFIX}.`,
    ]);
    expect(c.lines.filter((l) => l.startsWith("Not shared — "))).toHaveLength(2);
  });

  it("gives link commands that keep Vortex's old folder, and create the game's when it does not exist yet", () => {
    const [close, ini, load] = decideWinePrefix({ gameName: G, probe: probe() }).steps;
    expect(close).toBe("Close Vortex.");
    expect(ini).toBe(
      "Link the INI files to the game's folder. In a terminal: " +
        `mv '${VORTEX_PREFIX}/drive_c/users/steamuser/Documents/My Games/Fallout4' '${VORTEX_PREFIX}/drive_c/users/steamuser/Documents/My Games/Fallout4.before-link'` +
        ` && ln -s '${HEROIC_PREFIX}/pfx/drive_c/users/steamuser/Documents/My Games/Fallout4' '${VORTEX_PREFIX}/drive_c/users/steamuser/Documents/My Games/Fallout4'`,
    );
    expect(load).toMatch(
      new RegExp(`^Link plugins\\.txt, the load order to the game's folder\\. In a terminal: mkdir -p '${HEROIC_PREFIX}/pfx/drive_c/users/steamuser/AppData/Local/Fallout4' && mv `),
    );
  });

  it("quotes an apostrophe in a path for the shell", () => {
    const c = decideWinePrefix({ gameName: G, probe: probe({ folders: [folder({ gameLinuxPath: "/home/deck/Bob's Games/Fallout4" })] }) });
    expect(c.steps[1]).toContain("ln -s '/home/deck/Bob'\\''s Games/Fallout4' ");
  });

  it("offers running Vortex inside the game's prefix instead of linking — Heroic's or Steam's way", () => {
    expect(decideWinePrefix({ gameName: G, probe: probe() }).steps.join("\n")).toContain(`set its Wine prefix to ${HEROIC_PREFIX}.`);
    const steam = probe({
      game: { source: "steam", detail: "appmanifest", reached: "Z:\\s\\compatdata\\377160", explicit: true, appId: "377160", driveC: "Z:\\s" },
    });
    expect(decideWinePrefix({ gameName: G, probe: steam }).steps.join("\n")).toContain("protontricks-launch --appid 377160");
  });

  it("without Linux paths, still says which folder to replace with a link to which", () => {
    const { vortexLinuxPath: _dropped, ...noLinux } = folder();
    const c = decideWinePrefix({ gameName: G, probe: probe({ folders: [noLinux] }) });
    expect(c.steps[1]).toBe(
      "Replace C:\\users\\steamuser\\Documents\\My Games\\Fallout4 in Vortex's prefix with a link to Z:\\home\\deck\\Games\\Heroic\\Prefixes\\default\\Fallout 4 GOTY\\pfx\\drive_c\\users\\steamuser\\Documents\\My Games\\Fallout4, keeping the old folder under another name.",
    );
  });

  it("passes when every folder is shared", () => {
    const shared = folder({ state: "shared", detail: "a test file written into Vortex's copy appeared in the game's" });
    const c = decideWinePrefix({ gameName: G, probe: probe({ folders: [shared, { ...shared, rel: "AppData/Local/Fallout4" }] }) });
    expect(c.status).toBe("ok");
    expect(c.lines.slice(2)).toEqual([
      "Shared — the INI files: Documents/My Games/Fallout4 — a test file written into Vortex's copy appeared in the game's.",
      "Shared — the INI files: AppData/Local/Fallout4 — a test file written into Vortex's copy appeared in the game's.",
    ]);
  });

  it("never blocks on what it could not establish", () => {
    const { game: _game, ...noGame } = probe();
    const notFound = decideWinePrefix({ gameName: G, probe: { ...noGame, unresolved: "No Heroic or Steam record names a prefix for this game." } });
    expect(notFound.status).toBe("unknown");
    expect(notFound.lines[0]).toBe("No Heroic or Steam record names a prefix for this game.");
    const { gameUserDir: _user, ...noUser } = probe();
    expect(decideWinePrefix({ gameName: G, probe: noUser }).status).toBe("unknown");
    expect(decideWinePrefix({ gameName: G, probe: probe({ gameStarted: false, folders: [] }) }).status).toBe("unknown");
    expect(decideWinePrefix({ gameName: G, probe: probe({ folders: [folder({ state: "unprobed", detail: "EACCES" })] }) }).status).toBe(
      "unknown",
    );
    expect(decideWinePrefix({ gameName: G, probe: probe({ folders: [] }) }).status).toBe("unknown");
  });
});

describe("decideIniLeftovers", () => {
  it("is unknown without the game's defaults to compare against", () => {
    expect(decideIniLeftovers({ gameName: G, defaultsFile: undefined, leftovers: [] }).status).toBe("unknown");
  });

  it("passes with nothing left over, and warns — never blocks — otherwise", () => {
    expect(decideIniLeftovers({ gameName: G, defaultsFile: "Fallout4_Default.ini", leftovers: [] }).status).toBe("ok");
    const c = decideIniLeftovers({
      gameName: G,
      defaultsFile: "Fallout4_Default.ini",
      leftovers: [
        { file: "Fallout4Custom.ini", key: "sResourceDataDirsFinal", value: "", defaultValue: "STRINGS\\" },
        { file: "Fallout4.ini", key: "sResourceArchive2List", value: "Old.ba2" },
      ],
    });
    expect(c.status).toBe("warning");
    expect(c.lines).toEqual([
      "Fallout4Custom.ini: sResourceDataDirsFinal= (game default: STRINGS\\)",
      "Fallout4.ini: sResourceArchive2List=Old.ba2 (game default: not set)",
    ]);
  });
});

describe("decideGameFolder — what it did not check, and what it left alone", () => {
  it("says a GOG record is presence-only, and names tool DLLs it leaves alone", () => {
    const s = scan({});
    s.toolDlls = [{ dll: "flowchartx64.dll", owners: ["CreationKit.exe"] }];
    const c = decideGameFolder({ gameName: G, scan: s });
    expect(c.status).toBe("ok");
    expect(c.lines.join("\n")).toMatch(/presence, not content/);
    expect(c.lines.join("\n")).toMatch(/flowchartx64\.dll \(CreationKit\.exe\)/);
  });
});

describe("decideScreenSize", () => {
  const prefsPath = "C:\\Users\\p\\Documents\\My Games\\Skyrim Special Edition\\SkyrimPrefs.ini";
  const base = {
    gameName: "Skyrim Special Edition",
    prefsPath,
    prefs: { width: 1920, height: 1080, fullScreen: false, borderless: true },
    screen: { width: 2560, height: 1440 },
  };

  it("warns about a 1080p borderless window on a 1440p screen, naming both copies to fix", () => {
    const profile = "C:\\Users\\p\\AppData\\Roaming\\Vortex\\skyrimse\\profiles\\abc\\SkyrimPrefs.ini";
    const c = decideScreenSize({ ...base, profilePrefsPath: profile });
    expect(c.status).toBe("warning");
    expect(c.title).toBe("Skyrim Special Edition will open in a 1920x1080 window on your 2560x1440 screen.");
    expect(c.lines[0]).toMatch(/^SkyrimPrefs\.ini sets iSize W=1920 and iSize H=1080, and the game runs in a window \(borderless\)/);
    expect(c.steps[0]).toBe(`Open ${prefsPath} and, under [Display], set iSize W=2560 and iSize H=1440.`);
    expect(c.steps[1]).toContain(profile);
  });

  it("is fine when the window matches the screen, or the game runs full screen", () => {
    expect(decideScreenSize({ ...base, screen: { width: 1920, height: 1080 } }).status).toBe("ok");
    expect(decideScreenSize({ ...base, prefs: { ...base.prefs, fullScreen: true } }).status).toBe("ok");
  });

  it("lets SSE Display Tweaks decide when it sets the window itself", () => {
    const path = "D:\\Skyrim\\Data\\SKSE\\Plugins\\SSEDisplayTweaks.ini";
    // Upscale stretches the small window to the screen.
    expect(decideScreenSize({ ...base, tweaks: { path, borderless: true, borderlessUpscale: true } }).status).toBe("ok");
    // Its Fullscreen beats the Prefs file's windowed setting.
    expect(decideScreenSize({ ...base, tweaks: { path, fullscreen: true } }).status).toBe("ok");
    // Meridia's shipped setup: borderless, no upscale — the Prefs size decides.
    expect(
      decideScreenSize({ ...base, tweaks: { path, fullscreen: false, borderless: true, borderlessUpscale: false } }).status,
    ).toBe("warning");
    // Its Resolution line overrides iSize, so that is the line to change.
    const r = decideScreenSize({
      ...base,
      prefs: { ...base.prefs, width: 2560, height: 1440 },
      tweaks: { path, resolution: { width: 1920, height: 1080 } },
    });
    expect(r.status).toBe("warning");
    expect(r.steps).toEqual([`Open ${path} and set Resolution=2560x1440.`]);
  });

  it("never warns on what it could not read", () => {
    expect(decideScreenSize({ ...base, screen: undefined }).status).toBe("unknown");
    expect(decideScreenSize({ ...base, prefs: undefined }).status).toBe("unknown");
    expect(decideScreenSize({ ...base, prefs: { fullScreen: false } }).status).toBe("unknown");
  });
});
