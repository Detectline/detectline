import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { Geist, Geist_Mono, Poppins } from "next/font/google";
import { EnvBanner } from "@/components/EnvBanner";
import { Toaster } from "@/components/Toaster";
import { Analytics } from "@/components/site/Analytics";
import { CONTACT_EMAIL } from "@/components/site/contact-info";
import { SITE_URL } from "@/lib/site";
import "./demo.css";
import "./landing.css";
import "./scenes.css";
import "./globals.css";
import "./site.css";
import "./dashboard.css";
import "./theme-black.css";

// Headings: the logo typeface (Poppins). Body: Geist. Code: Geist Mono.
// subsets only picks the preloaded files; latin-ext stays in the CSS and loads when such
// characters appear on the page. Preloading an unused file prints a console warning.
// Poppins 600 isn't used anywhere; mono is only used in the demo and docs, so it isn't preloaded.
const display = Poppins({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-display",
});
// Closing heading ("Deploy on a Friday."): light italic Poppins; only used at the bottom of the
// home page, so it isn't preloaded
const displayLight = Poppins({
  subsets: ["latin"],
  weight: "200",
  style: "italic",
  variable: "--font-display-light",
  preload: false,
});
const body = Geist({ subsets: ["latin"], variable: "--font-body" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono", preload: false });

const DESCRIPTION =
  "Detectline tests every pull request's preview like a real user, checks the numbers on your checkout and flags broken changes before they reach production.";

// Search engines and share cards: relative URLs are resolved against SITE_URL. canonical is
// set in each public page's own metadata, not here (at the root every page would point home).
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Detectline: the AI QA agent that knows your product",
  description: DESCRIPTION,
  applicationName: "Detectline",
  keywords: [
    "AI QA agent",
    "automated QA testing",
    "end-to-end testing",
    "pull request preview testing",
    "Vercel preview testing",
    "regression testing",
    "checkout testing",
    "Playwright",
  ],
  openGraph: {
    type: "website",
    siteName: "Detectline",
    title: "Detectline: the AI QA agent that knows your product",
    description: DESCRIPTION,
  },
  twitter: { card: "summary_large_image" },
};

// Product info in search results (schema.org): organization and software
const STRUCTURED_DATA = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${SITE_URL}/#org`,
      name: "Detectline",
      url: SITE_URL,
      logo: `${SITE_URL}/brand/mark.png`,
      email: CONTACT_EMAIL,
    },
    {
      "@type": "SoftwareApplication",
      name: "Detectline",
      url: SITE_URL,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Web",
      description: DESCRIPTION,
      publisher: { "@id": `${SITE_URL}/#org` },
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
        description: "Open source. Tests run on your own Anthropic API key.",
      },
    },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The request's CSP nonce (middleware.ts): the analytics script only runs with it
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    // The site has one theme: black (theme-black.css). Written in the server output, no script needed.
    <html
      lang="en"
      data-theme="dark"
      style={{ colorScheme: "dark" }}
      className={`${display.variable} ${displayLight.variable} ${body.variable} ${mono.variable}`}
    >
      <body>
        <script
          type="application/ld+json"
          // Data block, not executed: no CSP nonce needed (the browser hides nonces, which would
          // cause a hydration mismatch warning). A constant object; escaping "<" keeps the script from closing
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(STRUCTURED_DATA).replace(/</g, "\\u003c"),
          }}
        />
        {children}
        <Toaster />
        <EnvBanner />
        <Analytics nonce={nonce} pathname={(await headers()).get("x-pathname") ?? "/"} />
      </body>
    </html>
  );
}
