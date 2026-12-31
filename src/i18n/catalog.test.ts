import { createInstance } from "i18next";
import { expect, it, vi } from "vitest";
import { studioCardTranslations } from "@/features/chat/components/studio-card-i18n";
import { messages } from "./catalog";
import { en } from "./en";
import { ko } from "./ko";
import { zh } from "./zh";

it("materializes each resource group once, including when i18next reads fallback keys", async () => {
  const choose = vi.fn((chinese: string) => chinese);
  const resource = messages(choose);
  expect(choose).not.toHaveBeenCalled();
  expect(Object.keys(resource)).toEqual(Object.keys(zh));
  expect(choose).not.toHaveBeenCalled();

  const instance = createInstance();
  await instance.init({ resources: { zh: { translation: resource } }, lng: "en", fallbackLng: "zh" });
  expect(instance.t("crash.title")).toBe(zh.crash.title);
  const calls = choose.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  expect(instance.t("crash.quit")).toBe(zh.crash.quit);
  expect(choose).toHaveBeenCalledTimes(calls);
  expect(Object.getOwnPropertyDescriptor(resource, "settings")?.get).toBeDefined();
  resource.settings = en.settings;
  expect(instance.t("settings.title")).toBe(en.settings.title);
  expect(resource.settings).toBe(en.settings);
});

it("keeps locale arrays and objects independent across reads and writes", () => {
  const copy = messages((_zh, english) => english);
  expect(copy.plugins.market.aiSteps).toEqual(en.plugins.market.aiSteps);
  copy.plugins.market.aiSteps.pop();
  expect(copy.plugins.market.aiSteps).toHaveLength(en.plugins.market.aiSteps.length - 1);
  expect(ko.plugins.market.aiSteps).not.toBe(en.plugins.market.aiSteps);
  expect(zh.plugins.market.aiSteps).not.toBe(ko.plugins.market.aiSteps);
});

it("localizes nested Studio dictionaries on demand without sharing mutable feature data", () => {
  const choose = vi.fn((_zh: string, english: string) => english);
  const copy = messages(choose);
  expect(choose).not.toHaveBeenCalled();
  const card = copy.studioCard;
  expect(card).toEqual(studioCardTranslations.en);
  expect(copy.studioCard).toBe(card);
  expect(card.actions).not.toBe(studioCardTranslations.en.actions);
  expect(card.actions).not.toBe(en.studioCard.actions);
  expect(Object.getOwnPropertyDescriptor(copy, "pluginsStudio")?.get).toBeDefined();
});
