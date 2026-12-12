import { expect, test } from "@playwright/test";

test("semantic roles honor all Color Scheme attributes and keep modifier styles", async ({ page }) => {
  await page.goto("/e2e/semanticStyle.html");
  for (const [selector, color] of [
    [".cm-sem-keyword", "rgb(153, 187, 221)"],
    [".cm-sem-namespace", "rgb(68, 102, 136)"],
    [".cm-sem-type", "rgb(85, 119, 153)"],
    [".cm-sem-function:not(.cm-sem-static)", "rgb(102, 136, 170)"],
    [".cm-sem-parameter", "rgb(119, 153, 187)"],
    [".cm-sem-constant", "rgb(136, 170, 204)"],
  ] as const) {
    const role = page.locator(selector);
    await expect(role).toHaveCSS("color", color);
    await expect(role).toHaveCSS("background-image", /rgb\(221, 238, 255\)/);
  }
  await expect(page.locator(".cm-sem-namespace")).toHaveCSS("font-style", "italic");
  for (const selector of [".cm-sem-type", ".cm-sem-function", ".cm-sem-parameter", ".cm-sem-constant"]) {
    await expect(page.locator(selector).first()).toHaveCSS("font-weight", "700");
  }
  await expect(page.locator(".cm-sem-function:not(.cm-sem-static)")).toHaveCSS("font-style", "normal");
  await expect(page.locator(".cm-sem-function:not(.cm-sem-static)")).toHaveCSS("text-decoration-line", "underline");
  await expect(page.locator(".cm-sem-function.cm-sem-static")).toHaveCSS("font-style", "italic");
  for (const role of [".cm-sem-function.cm-sem-deprecated", ".cm-sem-property.cm-sem-deprecated"]) {
    await expect(page.locator(role)).toHaveCSS("text-decoration-line", "line-through");
  }
});

test("palette pairs colour only marked text in both Islands schemes without a new request", async ({ page }) => {
  await page.clock.install();
  await page.goto("/e2e/semanticStyle.html?palette");
  const root = page.locator("html");
  const marks = page.locator("#coloured .cm-content .cm-sem-function .cm-sem-plugin-palette");
  const preview = page.locator("#line-preview .cm-sem-function .cm-sem-plugin-palette");
  const style = (selector: string, name: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), name);
  const distinct = () => marks.evaluateAll((els) => new Set(els.map((el) => getComputedStyle(el).color)).size);

  await expect(marks).toHaveCount(32);
  await expect(preview).toHaveCount(32);
  await expect(marks.first()).toHaveCSS("color", "rgb(0, 103, 71)");
  await expect(preview.nth(1)).toHaveCSS("color", "rgb(144, 76, 0)");
  expect(await distinct()).toBe(32);
  expect(await style("#coloured .cm-sem-plugin-palette", "--syn-function")).toBe(await style("html", "--syn-function"));
  expect(await style("#coloured .cm-sem-property", "color")).toBe(await style("#control .cm-sem-property", "color"));
  expect(await style("#coloured .cm-line", "color")).toBe(await style("#control .cm-line", "color"));
  await expect(page.locator("#control .cm-sem-plugin-palette, #invalid .cm-sem-plugin-palette")).toHaveCount(0);
  expect(await style("#invalid .cm-sem-function", "color")).toBe(await style("#control .cm-sem-function", "color"));
  for (const cls of ["cm-lsp-link", "cm-sem-inactive"]) {
    expect(await style(`#coloured .${cls} .cm-sem-plugin-palette`, "color")).toBe(
      await style(`#control .${cls}`, "color"),
    );
  }

  await page.clock.runFor(700);
  const calls = await root.getAttribute("data-palette-calls");
  await root.evaluate((el) => (el.dataset.theme = "dark"));
  await expect(marks.first()).toHaveCSS("color", "rgb(101, 219, 169)");
  await expect(preview.nth(1)).toHaveCSS("color", "rgb(251, 193, 109)");
  expect(await distinct()).toBe(32);

  await root.evaluate((el) => (el.dataset.contrast = "high"));
  await expect(root).toHaveAttribute("data-editor-palette", "off");
  await expect(marks.first()).toHaveCSS("color", await style("#control .cm-sem-function", "color"));
  await root.evaluate((el) => delete el.dataset.contrast);
  await expect(marks.first()).toHaveCSS("color", "rgb(101, 219, 169)");

  const pickScheme = (colorScheme: string) =>
    page.evaluate(async (colorScheme) => {
      const projectPath = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      useProject.setState({ settings: { editor: { colorScheme } } });
    }, colorScheme);
  await pickScheme("solarized-light");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(marks.first()).toHaveCSS("color", "rgb(0, 103, 71)");
  await pickScheme("unknown-scheme");
  await expect(root).toHaveAttribute("data-editor-palette", "off");
  await expect(marks.first()).toHaveCSS("color", await style("#control .cm-sem-function", "color"));
  await page.clock.runFor(700);
  await expect(root).toHaveAttribute("data-palette-calls", calls!);
});

test("palette foreground yields to system forced colours", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "forced-colors emulation requires Chromium");
  await page.goto("/e2e/semanticStyle.html?palette");
  const mark = page.locator("#coloured .cm-sem-plugin-palette").first();
  await expect(mark).toHaveCSS("color", "rgb(0, 103, 71)");
  await page.emulateMedia({ forcedColors: "active" });
  const base = await page.locator("#control .cm-sem-function").evaluate((el) => getComputedStyle(el).color);
  await expect(mark).toHaveCSS("color", base);
  await page.emulateMedia({ forcedColors: "none" });
  await expect(mark).toHaveCSS("color", "rgb(0, 103, 71)");
});
