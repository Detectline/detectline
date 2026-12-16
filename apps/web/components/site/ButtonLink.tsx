import Link from "next/link";
import type { ReactNode } from "react";

type Props = {
  href: string;
  children: ReactNode;
  /** holo: the holographic background behind the logo, white text (home page hero) */
  variant?: "fill" | "outline" | "holo";
  size?: "small" | "normal";
  arrow?: boolean;
};

/** A button whose fill sweeps left to right on hover. */
export function ButtonLink({ href, children, variant = "fill", size = "normal", arrow }: Props) {
  return (
    <Link href={href} className={`button button--${variant} button--${size}`}>
      <span>{children}</span>
      {arrow && (
        <svg width="7" height="12" viewBox="0 0 7 12" fill="none" aria-hidden>
          <path d="m1 1 5 5-5 5" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      )}
    </Link>
  );
}
