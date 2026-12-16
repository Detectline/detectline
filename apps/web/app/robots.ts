import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

/**
 * Search engines: public pages are crawled; account, dashboard and one-time pages are not.
 * Staging is already kept out of the index by Caddy's "noindex" header.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/dashboard",
        "/admin",
        "/account",
        "/invite",
        "/two-factor",
        "/reset-password",
        "/github",
        "/demo-store",
      ],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
