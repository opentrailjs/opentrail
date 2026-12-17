import { type Browser, expect, type Page, test } from "@playwright/test";

/** A new user with a team of their own, signed in, on the invoices page. */
async function newTeamMember(browser: Browser, name: string, team: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/sign-up");
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(`${name.toLowerCase()}-${crypto.randomUUID()}@example.com`);
  await page.getByLabel("Password").fill("a-long-password");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("Team name").fill(team);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page).toHaveURL(/\/invoices$/);
  return page;
}

async function createInvoice(page: Page, customer: string, amount: number): Promise<string> {
  await page.getByLabel("Customer").fill(customer);
  await page.getByLabel("Amount").fill(String(amount));
  await page.getByRole("button", { name: "New invoice" }).click();
  await expect(page).toHaveURL(/\/invoices\/[\w-]+$/);
  return page.url().split("/").pop() as string;
}

test("an invoice's history and the team feed show who changed what", async ({ browser }) => {
  const page = await newTeamMember(browser, "Abebe", "Orbit");
  await createInvoice(page, "Selam PLC", 100);

  const history = page.getByRole("complementary", { name: "History" });
  await expect(history.getByText("Abebe created the invoice")).toBeVisible();

  await page.getByLabel("Amount").fill("120");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  await expect(history.getByText("Abebe changed amount from 100 to 120")).toBeVisible();

  await page.getByLabel("Status").selectOption("sent");
  await page.getByLabel("Customer").fill("Selam Trading PLC");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(history.getByText("Abebe updated the invoice")).toBeVisible();
  await expect(history.getByText("status: draft → sent")).toBeVisible();
  await expect(history.getByText("customer: Selam PLC → Selam Trading PLC")).toBeVisible();

  await page.getByRole("link", { name: "All invoices" }).click();
  const team = page.getByRole("complementary", { name: "Team activity" });
  await expect(team.getByText("Abebe changed amount on invoice INV-001 from 100 to 120")).toBeVisible();
  await expect(team.getByText("Abebe created invoice INV-001")).toBeVisible();
});

test("deleting an invoice is recorded", async ({ browser }) => {
  const page = await newTeamMember(browser, "Hana", "Hana's team");
  await createInvoice(page, "Abay Bank", 50);
  await page.getByRole("button", { name: "Delete invoice" }).click();
  await expect(page).toHaveURL(/\/invoices$/);
  await expect(
    page.getByRole("complementary", { name: "Team activity" }).getByText("Hana deleted invoice INV-001"),
  ).toBeVisible();
});

test("another team can't read the invoice or its history", async ({ browser }) => {
  const abebe = await newTeamMember(browser, "Abebe", "Orbit");
  const id = await createInvoice(abebe, "Selam PLC", 100);

  const sara = await newTeamMember(browser, "Sara", "Another team");
  const feed = await sara.request.get(`/api/auth/audit/feed?targetType=invoice&targetId=${id}`);
  expect(feed.status()).toBe(200);
  expect((await feed.json()).events).toEqual([]);
  const response = await sara.goto(`/invoices/${id}`);
  expect(response?.status()).toBe(404);
});

test("the feed refuses requests without a session", async ({ request }) => {
  const response = await request.get("/api/auth/audit/feed");
  expect(response.status()).toBe(401);
});

test("a wrong password shows an error", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill("nobody@example.com");
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Wrong email or password.");
});

test("the audit log searches, filters and opens one event", async ({ browser }) => {
  const page = await newTeamMember(browser, "Abebe", "Orbit");
  await createInvoice(page, "Selam PLC", 100);
  await page.getByLabel("Amount").fill("120");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  await page.getByRole("link", { name: "All invoices" }).click();
  // The invoice page has its own Customer and Amount fields, so wait to leave it.
  await expect(page).toHaveURL(/\/invoices$/);
  await createInvoice(page, "Abay Bank", 50);

  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(page).toHaveURL(/\/activity$/);
  const rows = page.getByRole("row").filter({ hasNot: page.getByRole("columnheader") });
  // Sign-up, sign-in and team events come from Better Auth; the invoice events from withAudit.
  await expect(rows.filter({ hasText: "INV-002" }).first()).toBeVisible();

  await page.getByLabel("Search").fill("inv-001");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Abebe changed amount on invoice INV-001 from 100 to 120");

  await page.getByLabel("Search").fill("");
  await page.getByLabel("Action").selectOption("invoice.created");
  await expect(rows).toHaveCount(2);

  await rows.filter({ hasText: "INV-002" }).getByRole("button").click();
  const detail = page.getByRole("region", { name: "Event details" });
  await expect(detail.getByText("customer: empty → Abay Bank")).toBeVisible();
  await detail.getByRole("button", { name: "Only this record" }).click();
  await expect(page.getByText("Record: INV-002")).toBeVisible();
  await expect(rows).toHaveCount(1);

  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByLabel("Result").selectOption("failure");
  await expect(page.getByText("No events match these filters.")).toBeVisible();

  await page.getByRole("button", { name: "Clear filters" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  expect((await download).suggestedFilename()).toMatch(/^audit-events-\d{4}-\d{2}-\d{2}\.csv$/);
});

test("the audit log of one team never shows another team's events", async ({ browser }) => {
  const abebe = await newTeamMember(browser, "Abebe", "Orbit");
  await createInvoice(abebe, "Selam PLC", 100);

  const sara = await newTeamMember(browser, "Sara", "Another team");
  // Searching for Orbit's invoice finds nothing: Sara reads her own team's log only.
  const feed = await sara.request.get("/api/auth/audit/feed?search=selam");
  expect(feed.headers()["cache-control"]).toBe("no-store");
  expect((await feed.json()).events).toEqual([]);
  await sara.goto("/activity");
  await sara.getByLabel("Search").fill("abebe");
  await expect(sara.getByText("No events match these filters.")).toBeVisible();
});
