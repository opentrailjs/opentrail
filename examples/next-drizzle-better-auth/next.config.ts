import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  // The example lives in the Opentrail monorepo; an app of your own doesn't need this.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  serverExternalPackages: ["@libsql/client", "libsql"],
};

export default config;
