/**
 * The look tool: the agent looks at how the page really appears (a screenshot).
 *
 * The agent's normal page view is the accessibility tree (text); visual bugs like invisible text,
 * overlapping elements, broken images or a broken layout don't show there. look takes a masked screenshot
 * (password/card/OTP fields black) and gives it to the model as an image.
 *
 * - At most MAX_LOOKS_PER_RUN per run (so the model doesn't loop looking all the time).
 * - The screenshot is taken at a scale that doesn't exceed the model's image limit (long edge 2576 px):
 *   real pixels on high-density screens (sharp text), page pixels if it would exceed.
 * - The site's own failed images are measured exactly by the browser and added to the text.
 * - The image itself isn't written to the training trace: text masking can't be applied to images, and
 *   personal data shown as plain text on the page may remain in it. The trace keeps the size, hash
 *   (sha256) and the key of the masked screenshot in the api.
 */
import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { captureMaskedScreenshot } from "../browser/session";
import { findBrokenImages } from "../browser/visibility";

// For old imports (tests, the repro file)
export { findBrokenImages };

export const MAX_LOOKS_PER_RUN = 5;
/** Haiku 5.5 and later (the high-resolution class): images over this long edge are scaled down. */
export const MAX_IMAGE_LONG_EDGE = 2_576;

export interface LookCounter {
  used: number;
}

export interface LookResult {
  /** The text going to the model (English). */
  text: string;
  png: Buffer;
  width: number;
  height: number;
  sha256: string;
  brokenImages: string[];
}

/** The screen's size as an image: falls back to page pixels if real pixels exceed the limit. */
export async function pickScale(
  page: Page,
): Promise<{ scale: "device" | "css"; width: number; height: number }> {
  // The image size is the screen size given to the browser. innerWidth isn't used: on mobile a page
  // without a viewport tag returns a layout width like 980.
  // The expression is passed as text: helpers added by tsx aren't defined in the browser
  const [iw, ih, dpr] = (await page.evaluate("[innerWidth, innerHeight, devicePixelRatio]")) as [
    number,
    number,
    number,
  ];
  const size = page.viewportSize();
  const w = size?.width ?? iw;
  const h = size?.height ?? ih;
  const deviceLong = Math.max(w, h) * dpr;
  return deviceLong <= MAX_IMAGE_LONG_EDGE
    ? { scale: "device", width: Math.floor(w * dpr), height: Math.floor(h * dpr) }
    : { scale: "css", width: w, height: h };
}

export async function takeLook(page: Page, counter: LookCounter): Promise<LookResult> {
  if (counter.used >= MAX_LOOKS_PER_RUN) {
    throw new Error(
      `Look limit reached (${MAX_LOOKS_PER_RUN} screenshots per test). Continue with the page view.`,
    );
  }
  counter.used += 1;
  const { scale } = await pickScale(page);
  const png = await captureMaskedScreenshot(page, { scale });
  // The size is read from the image itself (PNG IHDR): no rounding differences
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const brokenImages = await findBrokenImages(page);
  const left = MAX_LOOKS_PER_RUN - counter.used;
  const text = [
    `Screenshot of the current screen (${width}x${height}). Password, card and code fields, email addresses and phone numbers are blacked out on purpose.`,
    ...(brokenImages.length
      ? [`Images on this page that failed to load: ${brokenImages.join(", ")}`]
      : []),
    `${left} look${left === 1 ? "" : "s"} left in this test.`,
  ].join("\n");
  return {
    text,
    png,
    width,
    height,
    sha256: createHash("sha256").update(png).digest("hex"),
    brokenImages,
  };
}
