/**
 * A short device name from a browser's User-Agent ("Chrome on Windows"), used by the session list
 * in Settings and the "new sign-in" email. Unknown values get a generic name.
 */
export interface DeviceInfo {
  browser: string;
  os: string;
  mobile: boolean;
}

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(e|A|iOS)?\//, "Edge"],
  [/\bOPR\/|\bOpera\b/, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  [/\bCriOS\/|(?:\b|Headless)Chrome\/|\bChromium\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];

const SYSTEMS: [RegExp, string][] = [
  [/\biPhone\b|\biPad\b|\biPod\b/, "iOS"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bLinux\b/, "Linux"],
];

export function parseUserAgent(ua: string | null | undefined): DeviceInfo {
  const s = ua ?? "";
  const browser = BROWSERS.find(([re]) => re.test(s))?.[1] ?? "";
  const os = SYSTEMS.find(([re]) => re.test(s))?.[1] ?? "";
  return { browser, os, mobile: /\bMobile\b|\biPhone\b|\bAndroid\b/.test(s) };
}

export function deviceLabel(ua: string | null | undefined): string {
  const d = parseUserAgent(ua);
  if (d.browser && d.os) return `${d.browser} on ${d.os}`;
  return d.browser || d.os || "Unknown device";
}
