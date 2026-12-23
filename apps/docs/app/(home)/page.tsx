import { DynamicCodeBlock } from "fumadocs-ui/components/dynamic-codeblock";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import { ArrowRight, Database, FileCode2, Lock, Plug, ShieldCheck, Workflow } from "lucide-react";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { SampleFeed } from "@/components/sample-feed";
import { repoUrl } from "@/lib/shared";

const files = {
  "audit.ts": `import { defineActions, opentrail } from "opentrail";
import { drizzleAdapter, withAudit } from "opentrail/drizzle";
import { db } from "@/db";

export const audit = opentrail({
  database: drizzleAdapter(db),
  actions: defineActions({
    "invoice.updated": { target: "invoice" },
  }),
  authorize: async (request) => {
    const user = await getUser(request); // your auth library
    return user ? { organizationId: user.organizationId } : false;
  },
});

export const auditedDb = withAudit(db, audit, {
  tables: { invoices: true },
});`,
  "route.ts": `// app/api/audit/[...path]/route.ts
import { toNextJsHandler } from "opentrail/next";
import { audit } from "@/lib/audit";

export const { GET, POST } = toNextJsHandler(audit);`,
  "feed.tsx": `"use client";
import { ActivityFeed, createOpentrailClient } from "opentrail/react";

const client = createOpentrailClient({ baseURL: "/api/audit" });

export function InvoiceHistory({ id }: { id: string }) {
  return <ActivityFeed client={client} target={{ type: "invoice", id }} />;
}`,
};

const features = [
  {
    icon: Database,
    title: "Your database",
    text: "Postgres, MySQL, SQLite or SQL Server through Drizzle, Prisma or Kysely. No service to run, and nothing sent anywhere unless you add a sink.",
  },
  {
    icon: FileCode2,
    title: "Typed actions",
    text: "Declared actions autocomplete, and an action logged with the wrong target fails to compile.",
  },
  {
    icon: Workflow,
    title: "Automatic changes",
    text: "Record inserts, updates and deletes with before and after values, without touching your routes.",
  },
  {
    icon: ShieldCheck,
    title: "Safe by default",
    text: "Passwords, tokens, keys and card numbers are hidden at any depth, after every plugin runs.",
  },
  {
    icon: Lock,
    title: "Locked feed",
    text: "The feed refuses every read until you say who sees what: a team, or only a person's own activity.",
  },
  {
    icon: Plug,
    title: "Better Auth plugin",
    text: "Sign-ins, password and email changes, two-factor, impersonation and team membership, with one line in your auth config.",
  },
];

/** Every import the package has, in the order of the docs. */
const imports = [
  ["opentrail", "opentrail(), log, query, context, redaction, plugins, delivery, checkpoints, retention and erasure"],
  ["opentrail/drizzle", "drizzleAdapter, withAudit and the table schemas"],
  ["opentrail/prisma", "prismaAdapter and opentrailExtension for Prisma 7"],
  ["opentrail/kysely", "kyselyAdapter, with SQL Server"],
  ["opentrail/better-auth", "opentrailAudit, the plugin that also serves the feed, and betterAuthContext"],
  ["opentrail/react", "ActivityFeed, useActivity and the client"],
  ["opentrail/explorer", "LogExplorer and useLogExplorer"],
  ["opentrail/next", "withOpentrail for route handlers"],
  ["opentrail/hono", "opentrailHono middleware"],
  ["opentrail/express", "opentrailExpress middleware"],
  ["opentrail/fastify", "the opentrailFastify plugin"],
  ["opentrail/nestjs", "OpentrailInterceptor"],
  ["opentrail/trpc", "opentrailTrpc middleware"],
  ["opentrail/kafka", "kafkaSource, kafkaProducer and kafkaSink"],
  ["opentrail/rabbitmq", "rabbitSource, rabbitPublisher and rabbitSink"],
  ["opentrail/webhook", "webhookSink and verifyWebhook"],
  ["opentrail/formats", "OCSF and CloudEvents for any sink"],
  ["opentrail/datadog", "datadogSink"],
  ["opentrail/splunk", "splunkSink for the HTTP Event Collector"],
  ["opentrail/s3", "s3Sink and archiveCheckpoints"],
  ["opentrail/metrics", "deliveryMetrics for OpenTelemetry"],
  ["opentrail/agent", "opentrailMcp, opentrailTools and auditTool for AI agents"],
  ["opentrail/test-utils", "runAdapterTests for your own adapter"],
] as const;

export default function HomePage() {
  return (
    <main className="relative flex flex-1 flex-col">
      <div className="opentrail-grid pointer-events-none absolute inset-x-0 top-0 h-[560px]" />

      <section className="relative mx-auto grid w-full max-w-6xl gap-12 px-6 pt-20 pb-16 lg:grid-cols-[1fr_1.1fr] lg:items-center">
        <div className="flex flex-col items-start gap-6">
          <span className="rounded-full border border-fd-border px-3 py-1 font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">
            Open source · MIT
          </span>
          <h1 className="text-4xl font-semibold leading-[1.1] tracking-tight sm:text-5xl">
            Audit logs for TypeScript apps, in your own database
          </h1>
          <p className="max-w-xl text-lg text-fd-muted-foreground">
            Opentrail answers who changed what, when, and from where. Add it in an afternoon and get a typed audit log,
            an activity feed and record history, with secrets hidden by default.
          </p>
          <CopyCommand command="npm i opentrail" />
          <div className="flex flex-wrap gap-3">
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 rounded-md bg-fd-primary px-4 py-2 text-sm font-medium text-fd-primary-foreground"
            >
              Get started <ArrowRight className="size-4" />
            </Link>
            <a
              href={repoUrl}
              className="rounded-md border border-fd-border px-4 py-2 text-sm font-medium hover:bg-fd-accent"
            >
              GitHub
            </a>
          </div>
        </div>

        <div className="min-w-0">
          <Tabs items={Object.keys(files)} className="bg-fd-card">
            {Object.entries(files).map(([name, code]) => (
              <Tab key={name} value={name}>
                <DynamicCodeBlock lang={name.endsWith(".tsx") ? "tsx" : "ts"} code={code} />
              </Tab>
            ))}
          </Tabs>
        </div>
      </section>

      <section className="relative mx-auto w-full max-w-6xl border-y border-fd-border">
        <div className="grid sm:grid-cols-2 lg:grid-cols-3">
          {features.map(({ icon: Icon, title, text }) => (
            <div
              key={title}
              className="flex flex-col gap-3 border-fd-border p-8 [&:not(:last-child)]:border-b sm:border-r"
            >
              <div className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">
                <Icon className="size-4" />
                {title}
              </div>
              <p className="text-sm leading-relaxed">{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="mx-auto grid w-full max-w-6xl gap-10 px-6 py-20 lg:grid-cols-2 lg:items-center">
        <div className="flex flex-col gap-4">
          <span className="font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">Activity feed</span>
          <h2 className="text-3xl font-semibold tracking-tight">Show people what changed, in plain words</h2>
          <p className="text-fd-muted-foreground">
            Mount one handler and drop in the feed. Each event becomes a sentence like "Abebe changed amount on invoice
            INV-001 from 100 to 120". Use the React components as they are, or copy the shadcn/ui version into your app.
          </p>
          <Link href="/docs/react" className="inline-flex items-center gap-2 text-sm font-medium">
            Read about the feed <ArrowRight className="size-4" />
          </Link>
        </div>
        <div className="rounded-lg border border-fd-border bg-fd-card p-6">
          <h3 className="mb-5 font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">Team activity</h3>
          <SampleFeed />
        </div>
      </section>

      <section className="mx-auto w-full max-w-6xl border-t border-fd-border px-6 py-20">
        <div className="mb-8 flex flex-col gap-4">
          <span className="font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">One package</span>
          <h2 className="text-3xl font-semibold tracking-tight">Import only what you use</h2>
          <p className="max-w-2xl text-fd-muted-foreground">
            Everything ships in <code>opentrail</code>. The ORMs, Better Auth, React and the framework libraries are
            optional peer dependencies, so you install only the ones you have.
          </p>
        </div>
        <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          {imports.map(([name, text]) => (
            <div key={name} className="flex flex-col gap-0.5 border-b border-fd-border pb-3">
              <dt className="font-mono text-sm">{name}</dt>
              <dd className="text-sm text-fd-muted-foreground">{text}</dd>
            </div>
          ))}
        </dl>
      </section>

      <footer className="mt-auto border-t border-fd-border">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-6 text-sm text-fd-muted-foreground">
          <span>Opentrail is open source under the MIT license.</span>
          <a href={repoUrl} className="hover:text-fd-foreground">
            GitHub
          </a>
        </div>
      </footer>
    </main>
  );
}
