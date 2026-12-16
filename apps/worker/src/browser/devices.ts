/**
 * The device the run uses. Mobile screen sizes, pixel density and browser identity aren't written by
 * hand: they're read from Playwright's verified device list.
 *
 * Android phones run in Chromium, iPhone in WebKit (Safari's engine): Safari-specific bugs (date fields,
 * position: sticky, 100vh, flex gap differences) are caught too.
 */
import { devices } from "playwright";
import type { RunDevice } from "@detectline/shared";

export interface DeviceProfile {
  id: RunDevice;
  /** The name going to the model and the report. */
  label: string;
  mobile: boolean;
  /** The run's browser (the default browser in Playwright's device list). */
  browser: "chromium" | "webkit";
  viewport: { width: number; height: number };
  /** browser.newContext() settings (just the viewport on desktop). */
  context: {
    viewport: { width: number; height: number };
    userAgent?: string;
    deviceScaleFactor?: number;
    isMobile?: boolean;
    hasTouch?: boolean;
  };
}

/** Playwright device -> context settings (fields like defaultBrowserType are dropped). */
function fromPlaywright(id: RunDevice, playwrightName: string, label: string): DeviceProfile {
  const d = devices[playwrightName];
  if (!d) throw new Error(`Not in the Playwright device list: ${playwrightName}`);
  return {
    id,
    label,
    mobile: true,
    browser: d.defaultBrowserType === "webkit" ? "webkit" : "chromium",
    viewport: d.viewport,
    context: {
      viewport: d.viewport,
      userAgent: d.userAgent,
      deviceScaleFactor: d.deviceScaleFactor,
      isMobile: d.isMobile,
      hasTouch: d.hasTouch,
    },
  };
}

const DESKTOP_VIEWPORT = { width: 1280, height: 800 };

export const DEVICE_PROFILES: Record<RunDevice, DeviceProfile> = {
  desktop: {
    id: "desktop",
    label: "Desktop",
    mobile: false,
    browser: "chromium",
    viewport: DESKTOP_VIEWPORT,
    context: { viewport: DESKTOP_VIEWPORT },
  },
  // Default mobile: 360 px width is the narrowest common Android screen; it catches the most overflow and
  // squeeze bugs
  galaxy_s24: fromPlaywright("galaxy_s24", "Galaxy S24", "Samsung Galaxy S24"),
  pixel_10_pro: fromPlaywright("pixel_10_pro", "Pixel 10 Pro", "Google Pixel 10 Pro"),
  iphone_17_pro: fromPlaywright("iphone_17_pro", "iPhone 17 Pro", "Apple iPhone 17 Pro"),
};

export function deviceProfile(device: RunDevice | undefined): DeviceProfile {
  return DEVICE_PROFILES[device ?? "desktop"];
}

/**
 * The device note added to the first message on mobile (English, goes to the model). Empty on desktop:
 * existing runs' prompts don't change.
 */
export function deviceContextBlock(profile: DeviceProfile): string {
  if (!profile.mobile) return "";
  const { width, height } = profile.viewport;
  return [
    `Device: ${profile.label} mobile phone, ${width}x${height} touch screen${profile.browser === "webkit" ? ", Safari browser" : ""}.`,
    "- Menus and links may be hidden behind a menu button; elements below the screen need scrolling.",
    '- If the page view has a "Layout:" line under the title, the page is wider than the phone screen and users must scroll sideways to see all of it. Report this as a problem.',
    "- Judge the flow as a phone user experiences it: something that cannot be reached or used on this screen is a bug.",
    "",
  ].join("\n");
}
