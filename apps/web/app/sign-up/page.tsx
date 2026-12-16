import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthPage } from "@/components/site/AuthPage";
import { AuthForm } from "@/components/site/AuthForm";
import { safeNext } from "@/lib/safe-next";
import { getAuthConfig } from "@/lib/auth-config";
import { getSession } from "@/lib/session";
import { oauthErrorMessage } from "@/lib/oauth-errors";

// Keep the return page when switching to the other form (e.g. a team invitation)
const withNext = (path: string, next?: string | null) =>
  next ? `${path}?next=${encodeURIComponent(next)}` : path;

export const metadata: Metadata = {
  title: "Create your Detectline account",
  alternates: { canonical: "/sign-up" },
};

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  // Page to return to after sign-up (and from the verification link), e.g. a team invitation
  const params = await searchParams;
  const next = safeNext(params.next);
  if (await getSession()) redirect(next ?? "/dashboard");
  const authConfig = await getAuthConfig();

  return (
    <AuthPage other={{ href: withNext("/sign-in", next), label: "Log In" }}>
      <AuthForm
        mode="sign-up"
        next={next}
        github={authConfig.github}
        initialError={oauthErrorMessage(params.error)}
      />
    </AuthPage>
  );
}
