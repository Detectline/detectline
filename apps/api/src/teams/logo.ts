/**
 * Team logo: the browser scales the image down (256 px) and sends it as a data URL; here its type and
 * size are checked and it's written to the database as base64. Only PNG, JPEG and WebP: SVG isn't
 * accepted (it can contain scripts). The file's first bytes must match the declared type.
 */
export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type LogoType = (typeof LOGO_TYPES)[number];

/** Maximum decoded image size (a logo scaled to 256 px stays well under it) */
export const LOGO_MAX_BYTES = 200 * 1024;

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

function magicMatches(type: LogoType, b: Buffer): boolean {
  if (type === "image/png")
    return b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return (
    b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

export type ParsedLogo = { type: LogoType; base64: string };

/** Checks the data URL; returns an error code if it isn't acceptable. */
export function parseLogo(dataUrl: string): ParsedLogo | { error: "logo_type" | "logo_size" } {
  const m = DATA_URL_RE.exec(dataUrl);
  if (!m) return { error: "logo_type" };
  const type = m[1] as LogoType;
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length === 0 || bytes.length > LOGO_MAX_BYTES) return { error: "logo_size" };
  if (!magicMatches(type, bytes)) return { error: "logo_type" };
  return { type, base64: bytes.toString("base64") };
}

/** The URL the web loads the logo from; the browser cache refreshes when the version changes. */
export const logoUrl = (teamId: string, updatedAt: Date | null) =>
  updatedAt ? `/api/me/teams/${teamId}/logo?v=${updatedAt.getTime()}` : null;
