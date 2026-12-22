import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

// The site is served from https://opentrail.dev. To host a copy under a path,
// build with DOCS_BASE_PATH=/docs-path and DOCS_SITE_URL set to its address.
const basePath = process.env.DOCS_BASE_PATH || undefined;
const siteUrl = process.env.DOCS_SITE_URL || (basePath ? "" : "https://opentrail.dev");

/** @type {import('next').NextConfig} */
const config = {
  output: "export",
  reactStrictMode: true,
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath ?? "", NEXT_PUBLIC_SITE_URL: siteUrl },
};

export default withMDX(config);
