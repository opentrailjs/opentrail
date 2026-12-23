export const appName = "Opentrail";
export const docsRoute = "/docs";
export const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
/** Full address of the site, for links in llms.txt. Falls back to paths from the site root. */
export const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || basePath;

/** What a link to a page shows when someone shares it: a title, a sentence and the picture. */
export function sharedPage({ title, description, path }: { title: string; description?: string; path: string }) {
  const images = [{ url: `${siteUrl}/og.png`, width: 1200, height: 630, alt: "Opentrail's activity feed" }];
  return {
    alternates: { canonical: `${siteUrl}${path}` },
    openGraph: { type: "website" as const, siteName: appName, title, description, url: `${siteUrl}${path}`, images },
    twitter: { card: "summary_large_image" as const, title, description, images },
  };
}

export const gitConfig = {
  user: "opentrailjs",
  repo: "opentrail",
  branch: "main",
};

export const repoUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
