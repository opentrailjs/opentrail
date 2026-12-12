import { llms, loader } from "fumadocs-core/source";
import { lucideIconsPlugin } from "fumadocs-core/source/plugins/lucide-icons";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { docsRoute, siteUrl } from "./shared";

const docs = defineDocs({
  dir: "content/docs",
  docs: { schema: pageSchema },
  meta: { schema: metaSchema },
});

export const source = loader({
  baseUrl: docsRoute,
  source: docs.toFumadocsSource(),
  plugins: [lucideIconsPlugin()],
});

/** The install tabs are components in the page; plain text readers get the npm command. */
function plainCommands(text: string): string {
  return text
    .replace(/<Install packages="([^"]+)"( dev)? \/>/g, (_, packages: string, dev?: string) =>
      ["```sh", `npm i ${dev ? "-D " : ""}${packages}`, "```"].join("\n"),
    )
    .replace(/<Run command="([^"]+)" \/>/g, (_, command: string) => ["```sh", `npx ${command}`, "```"].join("\n"))
    .replace(/<\/?Steps?>\n?/g, "");
}

export const docsLlms = llms(source, {
  renderPage: async (page) => `# ${page.data.title} (${page.url})

${plainCommands(await page.data.getText("processed"))}`,
  renderUrl: (item) => `${siteUrl}${/^\/.*\.(md|txt)$/.test(item.url) ? `/llms.mdx${item.url}` : item.url}`,
});
