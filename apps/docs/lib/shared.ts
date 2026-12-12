export const appName = "Opentrail";
export const docsRoute = "/docs";
export const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
/** Full address of the site, for links in llms.txt. Falls back to paths from the site root. */
export const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || basePath;

export const gitConfig = {
  user: "opentrailjs",
  repo: "opentrail",
  branch: "main",
};

export const repoUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
