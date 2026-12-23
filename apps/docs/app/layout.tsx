import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import { Provider } from "@/components/provider";
import { sharedPage, siteUrl } from "@/lib/shared";
import "./global.css";

const title = "Opentrail: audit logs for TypeScript apps";
const description =
  "Who changed what, when, and from where. Audit logs and activity feeds that run inside your app and store in your own database.";

export const metadata: Metadata = {
  // A copy hosted under another path has no full address, and then no link previews.
  ...(siteUrl.startsWith("http") ? { metadataBase: new URL(siteUrl) } : {}),
  title: { default: title, template: "%s | Opentrail" },
  description,
  ...sharedPage({ title, description, path: "/" }),
};

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col font-sans">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
