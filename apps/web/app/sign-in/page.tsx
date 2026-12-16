import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthPage } from "@/components/site/AuthPage";
import { AuthForm } from "@/components/site/AuthForm";
import { getAuthConfig } from "@/lib/auth-config";
import { getSession } from "@/lib/session";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { safeNext } from "@/lib/safe-next";

// Keep the return page when switching to the other form (e.g. a team invitation)
const withNext = (path: string, next?: string | null) =>
  next ? `${path}?next=${encodeURIComponent(next)}` : path;

export const metadata: Metadata = {
  title: "Sign in to Detectline",
  alternates: { canonical: "/sign-in" },
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  const params = await searchParams;
  const next = safeNext(params.next);
  if (await getSession()) redirect(next ?? "/dashboard");
  const authConfig = await getAuthConfig();

  return (
    <AuthPage other={{ href: withNext("/sign-up", next), label: "Sign Up" }}>
      <AuthForm
        mode="sign-in"
        next={next}
        github={authConfig.github}
        initialError={oauthErrorMessage(params.error)}
      />
    </AuthPage>
  );
}
