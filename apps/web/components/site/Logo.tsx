import { LogoMark } from "./LogoMark";

/**
 * The site logo: now the "d" mark (LogoMark) instead of text. width/height are the old text
 * logo's size; the mark is sized to that line height.
 */
export function Logo({ height }: { width?: number; height: number }) {
  return (
    <span className="logo" role="img" aria-label="detectline">
      <LogoMark size={Math.round(height * 1.4)} />
    </span>
  );
}
