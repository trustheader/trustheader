import { expect, test } from "@playwright/test";
import { focusAppearance, graphicalContrast, textContrast } from "./visual-measurements.mjs";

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
  const text = await textContrast(page.locator("body"), "p");
  expect(text).toHaveLength(1);
  expect(text[0]?.ratio).toBeCloseTo(21);
});

test("text selection includes small headings, buttons and populated input values", async ({
  page,
}) => {
  await page.setContent(`
    <div style="background: black; color: white">
      <h3>Detail heading</h3>
      <button style="background: black; color: white">Confirm</button>
      <input value="Synthetic value" style="background: black; color: white">
    </div>
  `);
  const text = await textContrast(page.locator("body"));
  expect(text.map((sample) => sample.tag)).toEqual(["H3", "BUTTON", "INPUT"]);
  for (const sample of text) expect(sample.ratio).toBeCloseTo(21);
});

test("text of a disabled control is left out, and of an enabled one is measured", async ({
  page,
}) => {
  await page.setContent(`
    <div style="background: white; color: black">
      <button style="background: white; color: #ddd">Enabled and too faint</button>
      <button disabled style="background: white; color: #ddd">Disabled <span>part</span></button>
      <button aria-disabled="true" style="background: white; color: #ddd">Also disabled</button>
      <p style="color: #ddd">Faint text beside a control</p>
    </div>
  `);
  const text = await textContrast(page.locator("body"));
  expect(text.map((sample) => sample.tag)).toEqual(["BUTTON", "P"]);
  for (const sample of text) expect(sample.ratio).toBeLessThan(4.5);
});

test("contrast resolves translucent OKLAB backgrounds and OKLAB foregrounds", async ({ page }) => {
  await page.setContent(`
    <div style="background: white">
      <div style="background: oklab(0 0 0 / 0.5)">
        <p style="color: white">White on composited grey</p>
      </div>
    </div>
    <div style="background: black">
      <p style="color: oklab(1 0 0)">OKLAB white on black</p>
    </div>
  `);
  const text = await textContrast(page.locator("body"));
  expect(text).toHaveLength(2);
  // Half-opacity black over white is mid-grey; allow one sRGB pixel of rounding.
  expect(text[0]?.ratio).toBeGreaterThan(3.9);
  expect(text[0]?.ratio).toBeLessThan(4.1);
  expect(text[1]?.ratio).toBeCloseTo(21);
});

test("graphical fills reuse the corrected composited-background instrument", async ({ page }) => {
  await page.setContent(`
    <div style="background: white">
      <div style="background: oklab(0 0 0 / 0.5)">
        <svg width="80" height="20"><rect width="20" height="20" fill="white" /></svg>
      </div>
    </div>
    <div style="background: black">
      <svg width="80" height="20"><rect width="20" height="20" fill="oklab(1 0 0)" /></svg>
    </div>
  `);
  const fills = await graphicalContrast(page.locator("body"));
  expect(fills).toHaveLength(2);
  expect(fills[0]?.ratio).toBeGreaterThan(3.9);
  expect(fills[0]?.ratio).toBeLessThan(4.1);
  expect(fills[1]?.ratio).toBeCloseTo(21);
});

test("graphical fills exclude zero-opacity SVG paint", async ({ page }) => {
  await page.setContent(`
    <div style="background: white">
      <svg width="120" height="20">
        <rect width="20" height="20" fill="black" fill-opacity="0" />
        <g opacity="0"><rect x="20" width="20" height="20" fill="black" /></g>
        <rect x="40" width="20" height="20" fill="black" />
      </svg>
    </div>
  `);
  const fills = await graphicalContrast(page.locator("body"));
  expect(fills).toHaveLength(1);
  expect(fills[0]?.ratio).toBeCloseTo(21);
});
