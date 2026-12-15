import { DynamicCodeBlock } from "fumadocs-ui/components/dynamic-codeblock";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";

const managers = [
  ["npm", (p: string, dev: boolean) => `npm i ${dev ? "-D " : ""}${p}`],
  ["pnpm", (p: string, dev: boolean) => `pnpm add ${dev ? "-D " : ""}${p}`],
  ["bun", (p: string, dev: boolean) => `bun add ${dev ? "-d " : ""}${p}`],
  ["yarn", (p: string, dev: boolean) => `yarn add ${dev ? "-D " : ""}${p}`],
] as const;

/** Runs a binary installed in the project, such as `opentrail` or `drizzle-kit`. */
const local = { npm: "npx", pnpm: "pnpm exec", bun: "bunx", yarn: "yarn" } as const;
/** Downloads and runs a package that isn't installed, such as `shadcn`. */
const remote = { npm: "npx", pnpm: "pnpm dlx", bun: "bunx", yarn: "yarn dlx" } as const;

/** Install command with npm, pnpm, bun and yarn tabs. The choice is remembered across the site. */
export function Install({ packages, dev = false }: { packages: string; dev?: boolean }) {
  return (
    <Tabs groupId="package-manager" persist items={managers.map(([name]) => name)}>
      {managers.map(([name, command]) => (
        <Tab key={name} value={name}>
          <DynamicCodeBlock lang="bash" code={command(packages, dev)} />
        </Tab>
      ))}
    </Tabs>
  );
}

/**
 * Runs a binary installed in the project with each package manager, e.g.
 * `opentrail generate`. Pass `download` for a package that isn't installed,
 * such as `shadcn@latest`.
 */
export function Run({ command, download = false }: { command: string; download?: boolean }) {
  const runners = download ? remote : local;
  return (
    <Tabs groupId="package-manager" persist items={managers.map(([name]) => name)}>
      {managers.map(([name]) => (
        <Tab key={name} value={name}>
          <DynamicCodeBlock lang="bash" code={`${runners[name]} ${command}`} />
        </Tab>
      ))}
    </Tabs>
  );
}
