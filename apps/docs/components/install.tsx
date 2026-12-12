import { DynamicCodeBlock } from "fumadocs-ui/components/dynamic-codeblock";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";

const managers = [
  ["npm", (p: string, dev: boolean) => `npm i ${dev ? "-D " : ""}${p}`],
  ["pnpm", (p: string, dev: boolean) => `pnpm add ${dev ? "-D " : ""}${p}`],
  ["bun", (p: string, dev: boolean) => `bun add ${dev ? "-d " : ""}${p}`],
  ["yarn", (p: string, dev: boolean) => `yarn add ${dev ? "-D " : ""}${p}`],
] as const;

const runners = { npm: "npx", pnpm: "pnpm dlx", bun: "bunx", yarn: "yarn dlx" } as const;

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

/** Runs a package binary with each package manager, e.g. `opentrail generate`. */
export function Run({ command }: { command: string }) {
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
