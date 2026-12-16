import type { Metadata } from "next";
import { SignOutButton } from "@/components/site/SignOutButton";
import { GithubAccount } from "@/components/app/GithubAccount";
import { ProfileCard } from "@/components/app/ProfileCard";
import { DeleteAccount, type DeletionPlan } from "@/components/app/DeleteAccount";
import { TwoFactorCard } from "@/components/app/TwoFactorCard";
import { PasswordCard } from "@/components/app/PasswordCard";
import { SessionsCard } from "@/components/app/SessionsCard";
import { apiGet } from "@/lib/api";
import { getAuthConfig } from "@/lib/auth-config";
import { getSession } from "@/lib/session";

export const metadata: Metadata = { title: "Settings · Detectline" };

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string; error?: string }>;
}) {
  const query = await searchParams;
  // Back from the email link: Better Auth adds ?error=… on failure
  const returned = query.error ? "error" : query.email === "link" ? "link" : null;
  const [session, github, authConfig, deletion] = await Promise.all([
    getSession(),
    apiGet<{ linked: boolean; login: string | null; accountId: string | null }>("/me/github"),
    getAuthConfig(),
    apiGet<DeletionPlan>("/me/account/deletion"),
  ]);
  const user = session!.user;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Settings</h1>
          <p>Your Detectline account.</p>
        </div>
      </header>
      <ProfileCard
        name={user.name}
        email={user.email}
        emailVerified={user.emailVerified}
        returned={returned}
      />
      <PasswordCard hasPassword={deletion?.hasPassword ?? true} email={user.email} />
      <TwoFactorCard
        enabled={user.twoFactorEnabled === true}
        method={
          user.twoFactorMethod === "email"
            ? "email"
            : user.twoFactorMethod === "totp"
              ? "totp"
              : null
        }
        email={user.email}
        hasPassword={deletion?.hasPassword ?? true}
      />
      <SessionsCard />
      <GithubAccount
        linked={github?.linked ?? false}
        login={github?.login ?? null}
        accountId={github?.accountId ?? null}
        enabled={authConfig.github}
      />
      <section className="card card--row">
        <div>
          <h2>Sign out</h2>
          <p className="card__note">Sign out of Detectline on this device.</p>
        </div>
        <SignOutButton />
      </section>
      <DeleteAccount email={user.email} plan={deletion} />
    </>
  );
}
