import Link from "next/link";
import type { ReactNode } from "react";
import { LogoMark } from "./LogoMark";

/**
 * Skeleton of the sign-in and sign-up pages: plain black background, logo on the left, a button to the
 * other page on the right, a narrow column in the middle, small links at the bottom. No menu or background visual.
 */
export function AuthPage({
  other,
  children,
}: {
  /** Top-right button: "Sign Up" on sign-in, "Log In" on sign-up */
  other: { href: string; label: string };
  children: ReactNode;
}) {
  return (
    <div className="vauth">
      <header className="vauth__top">
        <Link href="/" className="vauth__logo" aria-label="Detectline home">
          <LogoMark size={30} />
        </Link>
        <Link href={other.href} className="btn btn--glass btn--small vauth__other">
          {other.label}
        </Link>
      </header>
      <main className="vauth__main">{children}</main>
      <footer className="vauth__foot">
        <Link href="/privacy">Privacy Policy</Link>
        <Link href="/security">Security</Link>
      </footer>
    </div>
  );
}
