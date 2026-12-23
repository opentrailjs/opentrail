import { expect } from "vitest";
import type { Holds } from "../../src/index";

const failure = (run: Promise<unknown>) =>
  run.then(
    () => "went through",
    (e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`,
  );

/** The guard on the legal hold table: a hold can be placed and released, and nothing else. */
export async function checkHoldGuard(
  audit: { holds: Holds },
  exec: (sql: string) => Promise<unknown>,
  table: string,
  provider: "pg" | "mysql" | "sqlite" | "mssql",
): Promise<void> {
  const q = (name: string) => (provider === "mysql" ? `\`${name}\`` : provider === "mssql" ? `[${name}]` : `"${name}"`);
  const hold = await audit.holds.place({ reason: "Case 7", organizationId: "org_1" });
  const other = await audit.holds.place({ reason: "Case 8", target: { type: "invoice", id: "inv_4" } });
  const t = q(table);
  const one = `WHERE ${q("id")} = '${hold.id}'`;
  const at = `${q("released_at")} = ${q("created_at")}`;
  for (const change of [
    `DELETE FROM ${t} ${one}`,
    `DELETE FROM ${t}`,
    `UPDATE ${t} SET ${q("organization_id")} = 'org_2' ${one}`,
    `UPDATE ${t} SET ${q("reason")} = 'case 7' ${one}`,
    `UPDATE ${t} SET ${q("released_by")} = 'someone' ${one}`,
    `UPDATE ${t} SET ${at}, ${q("organization_id")} = 'org_2' ${one}`,
    ...(provider === "sqlite"
      ? [`INSERT OR REPLACE INTO ${t} ("id", "reason", "created_at") SELECT "id", 'x', "created_at" FROM ${t} ${one}`]
      : []),
    ...(provider === "pg" || provider === "mssql" ? [`TRUNCATE TABLE ${t}`] : []),
  ]) {
    expect(await failure(exec(change)), change).toMatch(/legal hold|append-only|TRUNCATE/i);
  }
  expect(await audit.holds.list({ active: true })).toMatchObject([
    { id: hold.id, reason: "Case 7", organizationId: "org_1" },
    { id: other.id },
  ]);

  expect(await audit.holds.release(hold.id, { reason: "Closed" })).toMatchObject({ active: false });
  const [released] = await audit.holds.list();
  expect(released).toMatchObject({ id: hold.id, active: false, releaseReason: "Closed", organizationId: "org_1" });
  for (const change of [`UPDATE ${t} SET ${q("released_at")} = NULL ${one}`, `DELETE FROM ${t} ${one}`]) {
    expect(await failure(exec(change)), change).toMatch(/legal hold/);
  }
}
