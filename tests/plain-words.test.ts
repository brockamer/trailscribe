import { describe, expect, test } from "vitest";

import {
  exactDuration,
  plainWeather,
  spokenDuration,
  spokenFeet,
  spokenMiles,
} from "../src/core/plain-words.js";

describe("plain words (#393)", () => {
  test.each([
    [60, "1 minute"],
    [540, "9 minutes"],
    [600, "about 10 minutes"],
    [1980, "about 35 minutes"],
    [3600, "about 1 hour"],
    [8100, "about 2 hours 15 minutes"],
    [7260, "about 2 hours"],
    [68760, "about 19 hours"],
  ])("spokenDuration(%d) = %s", (sec, words) => {
    expect(spokenDuration(sec)).toBe(words);
  });

  test.each([
    [0.1, "less than a quarter mile"],
    [0.25, "about half a mile"],
    [0.75, "about a mile"],
    [1.5, "about 1 and a half miles"],
    [6.1, "about 6 miles"],
    [6.4, "about 6 and a half miles"],
    [29.4, "about 29 miles"],
    [1234, "about 1,230 miles"],
  ])("spokenMiles(%d) = %s", (mi, words) => {
    expect(spokenMiles(mi)).toBe(words);
  });

  test.each([
    [49, undefined],
    [50, "about 50 feet"],
    [784, "about 780 feet"],
    [2349, "about 2,300 feet"],
  ])("spokenFeet(%d) = %s", (ft, words) => {
    expect(spokenFeet(ft)).toBe(words);
  });

  test.each([
    [undefined, undefined],
    ["", undefined],
    ["weather unavailable", undefined],
    ["73°F, 2mph, clear", "73°F, hardly any wind, clear"],
    ["73°F, 7mph, clear", "73°F, light wind, clear"],
    ["73°F, 14mph, fog", "73°F, steady wind, fog"],
    ["-4°F, 24mph, snow", "-4°F, strong wind, snow"],
    ["73°F, 25mph, rain", "73°F, very strong wind, rain"],
    ["73°F, 4mph, unknown", "73°F, light wind"],
    ["73°F, clear", "73°F, clear"],
    ["Sunny, 18°C", "Sunny, 18°C"],
  ])("plainWeather(%s) = %s", (text, words) => {
    expect(plainWeather(text)).toBe(words);
  });

  test.each([
    [2220, "37 min"],
    [8100, "2 h 15 min"],
    [7200, "2 h"],
    [68760, "19 h 6 min"],
  ])("exactDuration(%d) = %s", (sec, words) => {
    expect(exactDuration(sec)).toBe(words);
  });
});
