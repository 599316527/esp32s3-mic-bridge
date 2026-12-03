import { expect, test } from "bun:test";
import { resolveLanguage } from "./i18n";

test("uses the first supported browser language, including regional and script variants", () => {
  expect(resolveLanguage(["zh-Hant-TW", "en-US"])).toBe("zh");
  expect(resolveLanguage(["en-GB", "zh-CN"])).toBe("en");
  expect(resolveLanguage(["ja-JP", "zh-CN", "en-US"])).toBe("zh");
});

test("defaults to English when none of the browser preferences are supported", () => {
  expect(resolveLanguage(["fr-FR", "ja"])).toBe("en");
  expect(resolveLanguage([])).toBe("en");
});
