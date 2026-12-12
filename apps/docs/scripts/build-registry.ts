// Builds the shadcn/ui registry from packages/opentrail/registry.json into public/r,
// so `npx shadcn add <docs site>/r/activity-feed.json` copies the feed into an app.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "../../../packages/opentrail");
const outDir = join(here, "../public/r");

interface RegistryFile {
  path: string;
  type: string;
  target?: string;
}
interface RegistryItem {
  name: string;
  type: string;
  title?: string;
  description?: string;
  dependencies?: string[];
  files: RegistryFile[];
}

const registry = JSON.parse(await readFile(join(packageDir, "registry.json"), "utf8")) as {
  name: string;
  homepage: string;
  items: RegistryItem[];
};

await mkdir(outDir, { recursive: true });
for (const item of registry.items) {
  const files = await Promise.all(
    item.files.map(async (file) => ({
      path: file.path,
      type: file.type,
      target: file.target ?? `components/${file.path.split("/").pop()}`,
      content: await readFile(join(packageDir, file.path), "utf8"),
    })),
  );
  const out = { $schema: "https://ui.shadcn.com/schema/registry-item.json", ...item, files };
  await writeFile(join(outDir, `${item.name}.json`), `${JSON.stringify(out, null, 2)}\n`);
}
await writeFile(join(outDir, "registry.json"), `${JSON.stringify(registry, null, 2)}\n`);
console.log(`Wrote ${registry.items.length} registry item(s) to public/r.`);
