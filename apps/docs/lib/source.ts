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

/**
 * Commands and the secret's `.env` line are components in the page. Someone who reads the plain text, often
 * an assistant, gets the npm command and the line itself. A component this doesn't know fails the build.
 */
function plainCommands(text: string): string {
  const plain = text
    .replace(/<(Install|Run) ((?:[^"/>]|"(?:\\.|[^"\\])*")*)\/>/g, (_, name: string, attributes: string) => {
      const value = attributes.match(/(?:packages|command)=("(?:\\.|[^"\\])*")/)?.[1] ?? '""';
      const run = name === "Run" ? "npx " : /\bdev\b(?!=)/.test(attributes.replace(value, "")) ? "npm i -D " : "npm i ";
      return ["```sh", run + JSON.parse(value), "```"].join("\n");
    })
    .replace(
      "<GenerateSecret />",
      ['```sh title=".env"', "OPENTRAIL_SECRET= # what npx opentrail secret prints", "```"].join("\n"),
    )
    .replace(/<\/?Steps?>\n?/g, "");
  const left = plain.replace(/```[\s\S]*?```|`[^`\n]*`/g, "").match(/<(?!Tabs?\b|Callout\b)[A-Z]\w*[^>]*>/);
  if (left) throw new Error(`llms.txt would show ${left[0]} as it is. Turn it into text in lib/source.ts.`);
  return plain;
}

export const docsLlms = llms(source, {
  renderPage: async (page) => `# ${page.data.title} (${page.url})

${plainCommands(await page.data.getText("processed"))}`,
  renderUrl: (item) => `${siteUrl}${/^\/.*\.(md|txt)$/.test(item.url) ? `/llms.mdx${item.url}` : item.url}`,
});
