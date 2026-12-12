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
  const feed = await sara.request.get(`/api/audit/feed?targetType=invoice&targetId=${id}`);
  expect(feed.status()).toBe(200);
  expect((await feed.json()).events).toEqual([]);
  const response = await sara.goto(`/invoices/${id}`);
  expect(response?.status()).toBe(404);
});

test("the feed refuses requests without a session", async ({ request }) => {
  const response = await request.get("/api/audit/feed");
  expect(response.status()).toBe(403);
  expect(response.headers()["cache-control"]).toBe("no-store");
});

test("a wrong password shows an error", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill("nobody@example.com");
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Wrong email or password.");
});
