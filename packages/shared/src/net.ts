/**
 * Safety checks for addresses from outside (SSRF protection). Node only.
 *
 * Users give a test address and the worker's browser opens it. Unchecked, someone could pass
 * http://localhost:6379 or the cloud metadata address (169.254.169.254) and reach services inside
 * the server. This module only allows http(s) addresses on the public internet.
 *
 * The web app must not import this file: it's loaded separately as "@detectline/shared/net".
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

/** Converts an IPv4 address to a 32-bit number. */
function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inV4Range(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}

// IPv4 blocks that aren't public
const PRIVATE_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private network
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["168.63.129.16", 32], // Azure's internal service address
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private network (including Docker networks)
  ["192.0.0.0", 24], // IETF
  ["192.88.99.0", 24], // 6to4 relay
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private network
  ["198.18.0.0", 15], // benchmark
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

/** true if the address isn't on the public internet. */
export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return PRIVATE_V4.some(([base, bits]) => inV4Range(ip, base, bits));
  if (version !== 6) return true; // unknown format: stay on the safe side

  const h = parseV6(ip);
  if (!h) return true;
  const [a, b, c, d, e, f, g, i] = h;
  // IPv4-mapped (::ffff:127.0.0.1): the embedded IPv4 is checked however it's written
  if (!a && !b && !c && !d && !e && f === 0xffff) {
    return isPrivateIp(`${g >> 8}.${g & 255}.${i >> 8}.${i & 255}`);
  }
  // The public internet is only 2000::/3; loopback, local network, link-local, multicast, NAT64
  // and IPv4-compatible addresses (::127.0.0.1) all fall outside it
  if ((a & 0xe000) !== 0x2000) return true;
  if (a === 0x2002) return true; // 6to4: carries IPv4 inside
  if (a === 0x2001 && b < 0x0200) return true; // 2001::/23: Teredo, ORCHID (special purpose)
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x3fff && b < 0x1000) return true; // documentation
  return false;
}

type V6 = [number, number, number, number, number, number, number, number];

/** Splits an IPv6 address into eight 16-bit parts (including shortened, IPv4-suffixed and zoned forms). */
function parseV6(ip: string): V6 | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = s.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [p, q, r, t] = v4.slice(2).map(Number) as [number, number, number, number];
    s = `${v4[1]}${((p << 8) | q).toString(16)}:${((r << 8) | t).toString(16)}`;
  }
  const [left = "", right] = s.split("::");
  const parts = (x: string) => (x ? x.split(":") : []);
  const head = parts(left);
  const tail = right === undefined ? [] : parts(right);
  const gap = right === undefined ? 0 : 8 - head.length - tail.length;
  if (gap < 0) return null;
  const all = [...head, ...Array<string>(gap).fill("0"), ...tail].map((x) => parseInt(x, 16));
  if (all.length !== 8 || all.some((n) => !(n >= 0 && n <= 0xffff))) return null;
  return all as V6;
}

/** Resolves a host name; rejects it if any of its addresses is private. */
export async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new UnsafeUrlError(`Host is not allowed: ${host}`);
  }
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
        throw new UnsafeUrlError(`Host could not be resolved: ${host}`);
      });
  if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
    throw new UnsafeUrlError(`Host points to a private network: ${host}`);
  }
}

/** Allows only public http(s) addresses. Returns the normalized address. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError("Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("URLs with credentials are not allowed");
  }
  await assertPublicHost(url.hostname);
  return url;
}
