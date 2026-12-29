import { describe, expect, it } from "vitest";

import { deploySettles, parsePurgeMarker, purgeInterruptedMessage, type PurgeMarker } from "./purgeInterrupted";

const marker: PurgeMarker = {
  gameId: "fallout4",
  gameName: "Fallout 4",
  profileId: "ivy-profile",
  packageName: "Ivy's Hard Reset",
  startedAt: "2026-12-29T01:36:44.000Z",
};

const state = {
  persistent: {
    profiles: {
      "ivy-profile": { gameId: "fallout4" },
      "other-fo4": { gameId: "fallout4" },
      "skyrim-profile": { gameId: "skyrimse" },
    },
  },
};

describe("parsePurgeMarker", () => {
  it("accepts the marker it writes", () => {
    expect(parsePurgeMarker(JSON.parse(JSON.stringify(marker)))).toEqual(marker);
  });
  it("refuses anything missing a field or not an object", () => {
    const { profileId: _drop, ...partial } = marker;
    expect(parsePurgeMarker(partial)).toBeUndefined();
    expect(parsePurgeMarker(null)).toBeUndefined();
    expect(parsePurgeMarker("fallout4")).toBeUndefined();
    expect(parsePurgeMarker({ ...marker, gameId: 4 })).toBeUndefined();
  });
});

describe("deploySettles", () => {
  it("a deploy of the purged profile settles it", () => {
    expect(deploySettles(marker, "ivy-profile", state)).toBe(true);
  });
  it("a deploy of another profile of the same game settles it: the deployment is rebuilt", () => {
    expect(deploySettles(marker, "other-fo4", state)).toBe(true);
  });
  it("a deploy of another game does not", () => {
    expect(deploySettles(marker, "skyrim-profile", state)).toBe(false);
  });
  it("an unknown or missing profile does not", () => {
    expect(deploySettles(marker, "gone", state)).toBe(false);
    expect(deploySettles(marker, undefined, state)).toBe(false);
  });
});

describe("purgeInterruptedMessage", () => {
  it("names the game and the way back", () => {
    const text = purgeInterruptedMessage("Fallout 4");
    expect(text).toContain("Fallout 4");
    expect(text).toContain("Deploy now");
    expect(text).toContain("script extender");
  });
});
