import { defineConfig } from "tsdown";

// Optional peer libraries stay outside the bundle, so an app only installs the
// ones it uses.
const peers = [
  /^node:/,
  /^drizzle-orm/,
  /^@prisma\//,
  /^better-auth/,
  "react",
  /^react\//,
  "vitest",
  /^kysely/,
  /^express/,
  /^fastify/,
  /^@nestjs\//,
  /^rxjs/,
  /^@trpc\//,
];

export default defineConfig([
  {
    // Every server entry is built together, so they share one copy of the core
    // (one OpentrailError class, one id generator) through common chunks.
    entry: {
      index: "src/index.ts",
      drizzle: "src/drizzle/index.ts",
      prisma: "src/prisma/index.ts",
      kysely: "src/kysely/index.ts",
      "better-auth": "src/better-auth/index.ts",
      hono: "src/hono.ts",
      next: "src/next.ts",
      express: "src/express.ts",
      node: "src/node.ts",
      fastify: "src/fastify.ts",
      nestjs: "src/nestjs.ts",
      trpc: "src/trpc.ts",
      kafka: "src/kafka/index.ts",
      rabbitmq: "src/rabbitmq/index.ts",
      webhook: "src/webhook/index.ts",
      formats: "src/formats/index.ts",
      s3: "src/s3/index.ts",
      datadog: "src/datadog/index.ts",
      metrics: "src/metrics/index.ts",
      splunk: "src/splunk/index.ts",
      agent: "src/agent/index.ts",
      "test-utils": "src/test-utils/index.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: false,
    platform: "neutral",
    external: peers,
  },
  {
    // The browser entries import only types from the core, and the React ones
    // must start with "use client" for Next.js, so they are built on their own.
    // Built together, the React entries share opentrail/client and the hooks
    // instead of a second copy.
    entry: {
      client: "src/client/index.ts",
      react: "src/react/index.ts",
      explorer: "src/explorer/index.ts",
      // The auth client's plugin: types from the server plugin, and a few lines of code.
      "better-auth-client": "src/better-auth/client.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: false,
    platform: "neutral",
    external: peers,
    // opentrail/client has no React: a Server Component may import it.
    banner: ({ fileName }) => (/^(react|explorer)\.c?js$/.test(fileName) ? { js: '"use client";' } : undefined),
  },
  {
    entry: { cli: "src/cli/index.ts" },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    clean: false,
    platform: "node",
    external: peers,
  },
]);
