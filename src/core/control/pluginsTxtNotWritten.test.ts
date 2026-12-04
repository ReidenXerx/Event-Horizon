/**
 * alasdairn's PC, 2026-12-04: plugins.apply returned ok:true while plugins.txt
 * kept its 15:59 copy (no Hearthbrew.esp, Grid Inventory.esp still starred).
 */
import { describe, expect, it } from "vitest";

import { pluginsTxtNotWritten } from "./verbs";

describe("pluginsTxtNotWritten", () => {
  it("names what the file lacks and what it still loads", () => {
    const disk = { read: true, missingActive: ["Hearthbrew.esp"], unexpectedActive: ["Grid Inventory.esp"] };
    expect(pluginsTxtNotWritten(disk, [])).toEqual({
      missingActive: ["Hearthbrew.esp"],
      unexpectedActive: ["Grid Inventory.esp"],
    });
  });

  it("a file that matches, an unreadable file, and plugins Vortex does not list are not failures", () => {
    expect(pluginsTxtNotWritten({ read: true, missingActive: [], unexpectedActive: [] }, [])).toBeUndefined();
    expect(pluginsTxtNotWritten({ read: false }, [])).toBeUndefined();
    expect(pluginsTxtNotWritten({ read: true, missingActive: ["Gone.esp"], unexpectedActive: [] }, ["gone.esp"])).toBeUndefined();
  });
});
