"use client";

/**
 * Sign-in and sign-up form (a plain Vercel-style column; page skeleton in AuthPage). One component, two modes.
 */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { PRIVACY_POLICY_VERSION } from "@detectline/shared";
import { authClient } from "@/lib/auth-client";
import { TwoFactorStep } from "./TwoFactorStep";

type Mode = "sign-in" | "sign-up";

const MESSAGES: Record<string, string> = {
  USER_ALREADY_EXISTS: "An account with this email already exists. Sign in instead.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
    "An account with this email already exists. Sign in instead.",
  INVALID_EMAIL_OR_PASSWORD: "The email or password is incorrect.",
  PASSWORD_TOO_SHORT: "Use at least 8 characters for your password.",
  PRIVACY_NOT_ACCEPTED: "Accept the privacy policy to create an account.",
  INVALID_EMAIL: "Enter a valid email address.",
  EMAIL_NOT_VERIFIED: "Confirm your email first. We just sent you a new link.",
};

// Page to open from the verification link (when no post-sign-in page was given)
const AFTER_VERIFY = "/dashboard";

// Keep the return page when switching between sign-in and sign-up (e.g. a team invitation)
const withNext = (path: string, next?: string | null) =>
  next ? `${path}?next=${encodeURIComponent(next)}` : path;

export function AuthForm({
  mode,
  next,
  github = false,
  initialError = null,
}: {
  mode: Mode;
  next?: string | null;
  /** Message to show when back from GitHub with an error (lib/oauth-errors.ts) */
  initialError?: string | null;
  /** Whether GitHub sign-in is enabled (GitHub OAuth credentials set in the api) */
  github?: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(initialError);
  const [pending, setPending] = useState(false);
  // Sign-up done but email not verified: the "check your inbox" screen
  const [sentTo, setSentTo] = useState<string | null>(null);
  const signUp = mode === "sign-up";
  // With two-step verification on, the code step slides open in the same column after the password
  const [step, setStep] = useState<"credentials" | "code">("credentials");
  const [leaving, setLeaving] = useState<"fwd" | "back" | null>(null);
  const [entered, setEntered] = useState<"fwd" | "back" | null>(null);

  function go(to: "credentials" | "code") {
    const dir = to === "code" ? "fwd" : "back";
    // With reduced motion, switch directly
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStep(to);
      return;
    }
    setLeaving(dir);
    window.setTimeout(() => {
      setStep(to);
      setLeaving(null);
      setEntered(dir);
    }, 180);
  }

  // On the code step the browser's back button returns to the password step (the URL became /two-factor)
  useEffect(() => {
    const onPop = () => {
      if (window.location.pathname !== "/two-factor") setStep("credentials");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setError(null);
    setPending(true);

    const { data: result, error } = signUp
      ? await authClient.signUp.email({
          name: data.name,
          email: data.email,
          password: data.password,
          callbackURL: next ?? AFTER_VERIFY,
          // The api checks the accepted version (auth.ts); the form isn't sent until the box is checked
          ...({ privacyPolicyVersion: PRIVACY_POLICY_VERSION } as object),
        })
      : await authClient.signIn.email({
          email: data.email,
          password: data.password,
          callbackURL: next ?? AFTER_VERIFY,
        });

    if (error) {
      setPending(false);
      if (error.status === 429) {
        // The per-account limit (api: login-throttle.ts) lasts 15 min; the per-IP limit a few seconds
        setError(
          error.code === "TOO_MANY_LOGIN_ATTEMPTS"
            ? "Too many failed attempts for this email. Try again in 15 minutes, or reset your password."
            : "Too many attempts. Wait a minute and try again.",
        );
        return;
      }
      setError(
        (error.code && MESSAGES[error.code]) ??
          error.message ??
          "Something went wrong. Try again in a moment.",
      );
      return;
    }

    // Two-step verification on: the password is right, now the code is asked (the session opens with the code)
    if (!signUp && result && "twoFactorRedirect" in result && result.twoFactorRedirect) {
      setPending(false);
      // The page stays; the URL becomes /two-factor so a reload opens the same step
      window.history.pushState(null, "", withNext("/two-factor", next));
      go("code");
      return;
    }

    // With verification on, sign-up doesn't open a session (the token comes back empty)
    if (signUp && !result?.token) {
      setPending(false);
      setSentTo(data.email ?? "");
      return;
    }

    // The page the user wanted before sign-in (e.g. back from the GitHub install). Addresses
    // under /api aren't Next pages and need a full page navigation.
    if (next) {
      window.location.assign(next);
      return;
    }
    router.push("/dashboard");
    router.refresh();
  }

  if (sentTo !== null) {
    return (
      <div className="vauth__form">
        <h1 className="vauth__title">Check your inbox</h1>
        <p className="vauth__lede">
          We sent a confirmation link to <b>{sentTo}</b>. Open it to finish creating your account.
          The link expires in 24 hours.
        </p>
        <p className="vauth__switch">
          Didn&apos;t get it? Check your spam folder, or <Link href="/sign-in">log in</Link> to get
          a new link.
        </p>
      </div>
    );
  }

  const stageClass = [
    "vauth__stage",
    leaving && `vauth__stage--out-${leaving}`,
    !leaving && entered && `vauth__stage--in-${entered}`,
  ]
    .filter(Boolean)
    .join(" ");

  if (step === "code") {
    return (
      <div className={stageClass} key="code">
        <TwoFactorStep
          next={next ?? null}
          onBack={() => {
            window.history.replaceState(null, "", withNext("/sign-in", next));
            go("credentials");
          }}
        />
      </div>
    );
  }

  return (
    <div className={stageClass} key="credentials">
      <div className="vauth__form">
        <h1 className="vauth__title">
          {signUp ? "Sign up for Detectline" : "Log in to Detectline"}
        </h1>

        <form className="vauth__fields" onSubmit={onSubmit}>
          {signUp && (
            <label>
              <span className="sr-only">Name</span>
              <input
                className="vauth__input"
                name="name"
                placeholder="Name"
                autoComplete="name"
                required
                maxLength={100}
              />
            </label>
          )}
          <label>
            <span className="sr-only">Email address</span>
            <input
              className="vauth__input"
              name="email"
              type="email"
              placeholder="Email Address"
              autoComplete="email"
              required
            />
          </label>
          <label>
            <span className="sr-only">Password</span>
            <input
              className="vauth__input"
              name="password"
              type="password"
              placeholder={signUp ? "Password (8+ characters)" : "Password"}
              autoComplete={signUp ? "new-password" : "current-password"}
              required
              minLength={8}
            />
          </label>
          {!signUp && (
            <Link href="/forgot-password" className="vauth__forgot">
              Forgot password?
            </Link>
          )}

          {signUp && (
            <label className="vauth__check">
              <input name="privacy" type="checkbox" required />
              <span>
                I accept the{" "}
                <Link href="/privacy" target="_blank">
                  Privacy Policy
                </Link>
                .
              </span>
            </label>
          )}

          <ErrorToast message={error} />

          <button type="submit" className="btn btn--dark vauth__btn" disabled={pending}>
            {pending ? (signUp ? "Creating account…" : "Logging in…") : "Continue with Email"}
          </button>
        </form>

        {github && (
          <>
            <hr className="vauth__rule" />
            <button
              type="button"
              className="btn btn--glass vauth__btn"
              disabled={pending}
              onClick={async () => {
                setError(null);
                setPending(true);
                const { error } = await authClient.signIn.social({
                  provider: "github",
                  callbackURL: next ?? AFTER_VERIFY,
                  // On error we come back to this page with ?error=<code> and show the message
                  errorCallbackURL: withNext(signUp ? "/sign-up" : "/sign-in", next),
                });
                if (error) {
                  setPending(false);
                  setError("GitHub sign-in didn't work. Try again, or use your email.");
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
              </svg>
              Continue with GitHub
            </button>
            <p className="vauth__fine">
              GitHub creates an account if you don&apos;t have one, and you accept the{" "}
              <Link href="/privacy" target="_blank">
                Privacy Policy
              </Link>
              .
            </p>
          </>
        )}

        <p className="vauth__switch">
          {signUp ? (
            <>
              Already have an account? <Link href={withNext("/sign-in", next)}>Log In</Link>
            </>
          ) : (
            <>
              Don&apos;t have an account? <Link href={withNext("/sign-up", next)}>Sign Up</Link>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
