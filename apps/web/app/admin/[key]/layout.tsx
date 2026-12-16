import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { adminKeyMatches } from "@/lib/admin";
import "./admin.css";

// Hidden from search engines; the key is in the URL, so no Referer is sent to other sites.
// The title is set in page.tsx, not here: people without access see the 404 page's title.
export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default async function AdminLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ key: string }>;
}) {
  // Wrong key: 404 as if the page didn't exist (the api also checks identity, 2FA and the lock)
  if (!adminKeyMatches((await params).key)) notFound();
  return children;
}
