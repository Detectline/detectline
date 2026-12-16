import Link from "next/link";
import { CONTACT_EMAIL, GITHUB_URL, STATUS_URL } from "./contact-info";
import { LogoMark } from "./LogoMark";

export function Footer() {
  return (
    <footer className="footer">
      <div className="wrap">
        <div className="footer__grid">
          <div className="footer__brand">
            <LogoMark size={40} />
            <p>Nothing broken crosses the line.</p>
          </div>

          <nav className="footer__col" aria-label="Footer">
            <h2>Product</h2>
            <Link href="/#demo">See it work</Link>
            <Link href="/#how">How it works</Link>
            <Link href="/#local">Local checkout</Link>
            <Link href="/#get-started">Get started</Link>
            <Link href="/docs">Docs</Link>
            <a href={GITHUB_URL}>GitHub</a>
            <a href={STATUS_URL}>System status</a>
            <Link href="/sign-in">Sign in</Link>
          </nav>

          <div className="footer__col">
            <h2>Contact</h2>
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/security">Security</Link>
          </div>
        </div>

        <div className="footer__base">
          <span>© 2026 Detectline</span>
        </div>
      </div>
    </footer>
  );
}
