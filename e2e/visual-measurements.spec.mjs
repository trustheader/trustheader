import { expect, test } from "@playwright/test";
import { focusAppearance, textContrast } from "./visual-measurements.mjs";

test("focus contrast uses the painted surround for an offset outline", async ({ page }) => {
  await page.setContent(`
    <div style="background: white; padding: 20px">
      <button id="offset-pass" style="background: black; outline: 2px solid black; outline-offset: 2px">Offset pass</button>
    </div>
    <div style="background: black; padding: 20px">
      <p id="white-on-black" style="color: white">Opaque black remains a painted background.</p>
      <button id="offset-fail" style="background: white; outline: 2px solid black; outline-offset: 2px">Offset fail</button>
      <button id="inset-pass" style="background: white; outline: 2px solid black; outline-offset: -2px">Inset pass</button>
    </div>
  `);
  const outsidePass = await focusAppearance(page.locator("#offset-pass"));
  const outsideFail = await focusAppearance(page.locator("#offset-fail"));
  const insetPass = await focusAppearance(page.locator("#inset-pass"));
  expect(outsidePass.visible).toBe(true);
  expect(outsidePass.contrast).toBeCloseTo(21);
  expect(outsideFail.contrast).toBeCloseTo(1);
  expect(insetPass.contrast).toBeCloseTo(21);
  const text = await textContrast(page.locator("body"));
  expect(text).toHaveLength(1);
  expect(text[0]?.ratio).toBeCloseTo(21);
});
