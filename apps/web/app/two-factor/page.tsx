import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthPage } from "@/components/site/AuthPage";
import { TwoFactorStep } from "@/components/site/TwoFactorStep";
import { safeNext } from "@/lib/safe-next";
import { getSession } from "@/lib/session";

export const metadata: Metadata = { title: "Two-step verification · Detectline" };

/**
 * The second sign-in step. It normally opens inside the sign-in form (AuthForm); this page shows
 * the same step when the URL is opened directly or the page is reloaded during the code step.
 */
export default async function TwoFactorPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const next = safeNext((await searchParams).next);
  if (await getSession()) redirect(next ?? "/dashboard");
  return (
    <AuthPage other={{ href: "/sign-in", label: "Log In" }}>
      <TwoFactorStep next={next} />
    </AuthPage>
  );
}
