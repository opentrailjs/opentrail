import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

// For GitHub Pages without a custom domain, build with DOCS_BASE_PATH=/opentrail
// and DOCS_SITE_URL=https://opentrailjs.github.io/opentrail.
const basePath = process.env.DOCS_BASE_PATH || undefined;

/** @type {import('next').NextConfig} */
const config = {
  output: "export",
  reactStrictMode: true,
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath ?? "", NEXT_PUBLIC_SITE_URL: process.env.DOCS_SITE_URL ?? "" },
};

export default withMDX(config);
