import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import { GenerateSecret } from "@/components/generate-secret";
import { Install, Run } from "@/components/install";

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    GenerateSecret,
    Install,
    Run,
    Step,
    Steps,
    Tab,
    Tabs,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
