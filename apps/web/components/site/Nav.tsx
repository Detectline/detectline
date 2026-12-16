"use client";

/**
 * Top menu: a fixed, translucent bar at the top of the page.
 * Shows "Account" when signed in, "Sign up" otherwise ("Sign in" is in the mobile menu and footer).
 * On mobile the menu button opens a panel.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { AccountMenu } from "@/components/site/AccountMenu";
import { ButtonLink } from "@/components/site/ButtonLink";
import { LogoMark } from "@/components/site/LogoMark";

const LINKS = [
  { href: "/#demo", label: "Product" },
  { href: "/#how", label: "How it works" },
  { href: "/#local", label: "Local checkout" },
  { href: "/#get-started", label: "Get started" },
  { href: "/docs", label: "Docs" },
];

export function Nav() {
  const pathname = usePathname();
  const { data: session, isPending } = authClient.useSession();
  const [open, setOpen] = useState(false);

  // Close the menu on Escape or when switching to desktop width; lock page scroll while open
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const desktop = window.matchMedia("(min-width: 1024px)");
    const onDesktop = (e: MediaQueryListEvent) => e.matches && setOpen(false);
    window.addEventListener("keydown", onKey);
    desktop.addEventListener("change", onDesktop);
    document.body.classList.add("is-locked");
    return () => {
      window.removeEventListener("keydown", onKey);
      desktop.removeEventListener("change", onDesktop);
      document.body.classList.remove("is-locked");
    };
  }, [open]);

  const close = () => setOpen(false);
  const signedIn = Boolean(session);

  return (
    <header className="nav">
      <div className="nav__bar wrap">
        <Link href="/" className="nav__logo" aria-label="Detectline home" onClick={close}>
          <LogoMark size={34} />
        </Link>

        <nav className="nav__links" aria-label="Main">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={pathname === l.href ? "page" : undefined}
            >
              {l.label}
            </Link>
          ))}
        </nav>

        <div className={`nav__actions${isPending ? " is-pending" : ""}`}>
          {session ? (
            <AccountMenu name={session.user.name} email={session.user.email} />
          ) : (
            <>
              <ButtonLink href="/sign-up" size="small">
                Sign up
              </ButtonLink>
            </>
          )}
          <button
            type="button"
            className="nav__toggle"
            aria-expanded={open}
            aria-controls="nav-menu"
            aria-label={open ? "Close menu" : "Open menu"}
            onClick={() => setOpen((v) => !v)}
          >
            <span />
            <span />
          </button>
        </div>
      </div>

      {open && (
        <nav id="nav-menu" className="nav__menu" aria-label="Mobile">
          {LINKS.map((l) => (
            <Link key={l.href} href={l.href} onClick={close}>
              {l.label}
            </Link>
          ))}
          {signedIn ? (
            <>
              <Link href="/dashboard" onClick={close}>
                Dashboard
              </Link>
              <Link href="/dashboard/settings" onClick={close}>
                Account settings
              </Link>
              <Link href="/dashboard/usage" onClick={close}>
                Usage
              </Link>
              <button
                type="button"
                className="btn btn--glass"
                onClick={async () => {
                  close();
                  await authClient.signOut();
                  window.location.assign("/");
                }}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <Link href="/sign-in" onClick={close}>
                Sign in
              </Link>
            </>
          )}
        </nav>
      )}
    </header>
  );
}
