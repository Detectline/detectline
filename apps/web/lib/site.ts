/** The site's public address: canonical links, sitemap, robots and social cards use it. */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://detectline.ai").replace(
  /\/$/,
  "",
);
