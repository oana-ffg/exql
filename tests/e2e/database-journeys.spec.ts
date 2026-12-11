import { csvForRows, exactJson, normalizeCsv } from "../support/exports";
import { editedTypeValues } from "../support/type-values";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  connectionString,
  databaseName,
  DisposableDatabase,
  DisposableLogin,
  execute,
  rows,
  sqlLoginsAccepted,
  tableRows,
} from "../support/database";
import {
  connect,
  editCell,
  fillConnection,
  gridCell,
  openTable,
  runSql,
  stubFolderPicker,
} from "../support/ui";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await connect(page);
});

async function save(page: Page) {
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toHaveCount(0);
}

test("a failed second batch shows earlier rows and messages alongside the error and copies all output", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const response = await runSql(
    page,
    "SELECT 42 AS Answer; PRINT 'first batch completed';\nGO\nTHROW 50000, 'Second batch failed', 1;",
  );
  expect(response.status()).toBe(200);
  await expect(page.locator('[data-cell="0:0"]')).toHaveText("42");
  await expect(page.getByRole("alert")).toContainText(
    "Stopped at batch 2 of 2",
  );
  await expect(page.getByRole("alert")).toContainText("Second batch failed");
  await page.locator(".query-messages summary").click();
  await expect(page.locator(".query-messages pre")).toHaveText(
    "first batch completed",
  );
  await expect(
    page.getByRole("status").filter({ hasText: "Query completed" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Copy all as text", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("Copied 1 result");
  const copied = (
    await page.evaluate(() => navigator.clipboard.readText())
  ).replaceAll("\r\n", "\n");
  expect(copied).toContain('"Answer"\n"42"');
  expect(copied).toContain("first batch completed");
  expect(copied).toContain("Error\n```text\nStopped at batch 2 of 2");
  expect(copied).toContain("Second batch failed");
});

test("a messages-only failed run has an error without a success notice", async ({
  page,
}) => {
  const response = await runSql(
    page,
    "PRINT 'before failure';\nGO\nTHROW 50000, 'Messages-only failure', 1;",
  );
  expect(response.status()).toBe(200);
  await expect(page.getByRole("alert")).toContainText("Messages-only failure");
  await expect(
    page.getByRole("status").filter({ hasText: "Query completed" }),
  ).toHaveCount(0);
  await page.locator(".query-messages summary").click();
  await expect(page.locator(".query-messages pre")).toHaveText(
    "before failure",
  );
});

test("Save commits multi-row multi-cell edits; NULL, empty text and Discard remain distinct", async ({
  page,
}) => {
  await openTable(page);
  await editCell(page, 0, "Title", "Committed æøå 日本語");
  await editCell(page, 0, "Priority", "9");
  await editCell(page, 1, "Notes", "");
  await editCell(page, 1, "Active", "false");
  await page.locator('[data-cell="0:6"]').click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Set cell to NULL", exact: true })
    .click();
  await save(page);
  expect(
    await rows(
      databaseName,
      "SELECT Id,Title,Priority,Notes,Active FROM dbo.WorkItems WHERE Id<=2 ORDER BY Id",
    ),
  ).toEqual([
    {
      Id: 1,
      Title: "Committed æøå 日本語",
      Priority: 9,
      Notes: null,
      Active: true,
    },
    {
      Id: 2,
      Title: "Query result export",
      Priority: 2,
      Notes: "",
      Active: false,
    },
  ]);
  const before = await tableRows(databaseName, "WorkItems");
  await editCell(page, 0, "Title", "Discard me");
  await editCell(page, 1, "Priority", "8");
  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  expect(await tableRows(databaseName, "WorkItems")).toEqual(before);
  await expect(page.locator('[data-cell="0:1"]')).toHaveText(
    "Committed æøå 日本語",
  );
});

test("a concurrent external writer makes Save reject and roll back the entire UI batch", async ({
  page,
}) => {
  await openTable(page);
  await editCell(page, 0, "Title", "Must roll back");
  await editCell(page, 1, "Priority", "9");
  await execute(
    databaseName,
    "UPDATE dbo.WorkItems SET Notes=N'external update' WHERE Id=2;",
  );
  const expected = await tableRows(databaseName, "WorkItems");
  const saved = page.waitForResponse((response) =>
    response.url().endsWith("/edit"),
  );
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect((await saved).status()).toBe(409);
  await expect(page.getByRole("alert")).toContainText(/changed|conflict/i);
  expect(await tableRows(databaseName, "WorkItems")).toEqual(expected);
});

test("a read-only login can browse, but SQL Server refuses its grid save and SQL mutations", async ({
  page,
}) => {
  test.skip(
    !(await sqlLoginsAccepted()),
    "The server accepts only Windows authentication, so no read-only SQL login can be created; CI servers accept SQL logins.",
  );
  const reader = await new DisposableLogin().create(databaseName);
  try {
    await connect(page, databaseName, reader);
    const before = await tableRows(databaseName, "WorkItems");
    await openTable(page);
    await editCell(page, 0, "Title", "Not allowed");
    const saved = page.waitForResponse((response) =>
      response.url().endsWith("/edit"),
    );
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    expect((await saved).status()).toBe(400);
    await expect(page.getByRole("alert")).toContainText(
      "UPDATE permission was denied",
    );
    // The refused edit stays staged, so it can be copied or saved elsewhere.
    await expect(
      page.getByText("1 unsaved cell", { exact: true }),
    ).toBeVisible();
    await expect(await gridCell(page, 0, "Title")).toHaveText("Not allowed");
    expect(await tableRows(databaseName, "WorkItems")).toEqual(before);

    page.once("dialog", (dialog) => dialog.accept());
    await page
      .getByRole("button", { name: "Discard changes", exact: true })
      .click();
    const deleted = await runSql(page, "DELETE dbo.WorkItems WHERE Id=1;");
    expect(deleted.status()).toBe(400);
    await expect(page.getByRole("alert")).toContainText(
      "DELETE permission was denied",
    );
    expect(await tableRows(databaseName, "WorkItems")).toEqual(before);
  } finally {
    await reader.dispose();
  }
});

test("grid edits round-trip every editable type without numeric, binary or date loss", async ({
  page,
}) => {
  await openTable(page, "TypeSamples");
  const values = editedTypeValues;
  for (const [column, value] of Object.entries(values))
    await editCell(page, 0, column, value);
  await save(page);
  const [actual] = await tableRows(databaseName, "TypeSamples");
  expect(actual).toMatchObject(values);
  expect(actual.Derived).toBe("3");
  for (const [column, value] of Object.entries(values))
    await expect(await gridCell(page, 0, column)).toHaveText(value);
});

test("views, tables without keys and identity/computed/rowversion cells are read-only in the grid", async ({
  page,
}) => {
  for (const table of ["OpenWorkItems", "NoPrimaryKey"]) {
    await openTable(page, table);
    await page.locator('[data-cell="0:0"]').dblclick();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.locator('[data-cell="0:0"]').click({ button: "right" });
    await expect(
      page.getByRole("menuitem", { name: "Edit cell…", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
  }
  for (const [table, column] of [
    ["WorkItems", "Id"],
    ["WorkItems", "Version"],
    ["TypeSamples", "Derived"],
  ]) {
    await openTable(page, table);
    await (await gridCell(page, 0, column)).dblclick();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("SQL editor commits mutations and Ctrl+Enter executes only its selection", async ({
  page,
}) => {
  const response = await runSql(
    page,
    "INSERT dbo.CommandLog VALUES(1,N'inserted'),(2,N'delete'); UPDATE dbo.CommandLog SET Message=N'updated' WHERE Id=1; DELETE dbo.CommandLog WHERE Id=2;",
  );
  expect(response.ok(), await response.text()).toBe(true);
  expect(
    await rows(databaseName, "SELECT * FROM dbo.CommandLog ORDER BY Id"),
  ).toEqual([{ Id: 1, Message: "updated" }]);
  const editor = page.locator(".cm-content");
  await editor.fill(
    "INSERT dbo.CommandLog VALUES(3,N'selected');\nINSERT dbo.CommandLog VALUES(4,N'not selected');",
  );
  await editor.press("Control+Home");
  await editor.press("Shift+End");
  const selected = page.waitForResponse((response) =>
    response.url().endsWith("/query"),
  );
  await editor.press("Control+Enter");
  expect((await selected).ok()).toBe(true);
  expect(
    await rows(databaseName, "SELECT * FROM dbo.CommandLog ORDER BY Id"),
  ).toEqual([
    { Id: 1, Message: "updated" },
    { Id: 3, Message: "selected" },
  ]);
  const sets = await runSql(
    page,
    "SELECT 17 AS FirstValue; SELECT N'第二' AS SecondValue;",
  );
  expect(sets.ok()).toBe(true);
  await expect(page.locator(".result-tab")).toHaveCount(2);
  await expect(
    page.getByRole("gridcell", { name: "17", exact: true }),
  ).toBeVisible();
  await page.locator(".result-tab").nth(1).click();
  await expect(
    page.getByRole("gridcell", { name: "第二", exact: true }),
  ).toBeVisible();
});

test("leaving the SQL editor forgets its selection, so Run executes the whole visible script", async ({
  page,
}) => {
  const panel = page.getByRole("tabpanel");
  await panel
    .getByRole("button", { name: "New query SQL", exact: true })
    .click();
  const editor = panel.locator(".cm-content");
  await editor.fill(
    "INSERT dbo.CommandLog VALUES(1,N'first line');\nINSERT dbo.CommandLog VALUES(2,N'second line');",
  );
  await editor.press("Control+Home");
  await editor.press("Shift+End");
  await expect(
    panel.getByRole("button", { name: /^Run selection/ }),
  ).toBeVisible();
  await openTable(page);
  await panel
    .locator(".tab-bar")
    .getByRole("button", { name: "SQL query", exact: true })
    .click();
  const run = panel.getByRole("button", { name: /^Run SQL/ });
  await expect(run).toBeVisible();
  const response = page.waitForResponse((response) =>
    response.url().endsWith("/query"),
  );
  await run.click();
  expect((await response).ok()).toBe(true);
  expect(
    await rows(databaseName, "SELECT * FROM dbo.CommandLog ORDER BY Id"),
  ).toEqual([
    { Id: 1, Message: "first line" },
    { Id: 2, Message: "second line" },
  ]);
});

test("an error after a committed statement reports failure and preserves the earlier commit", async ({
  page,
}) => {
  const response = await runSql(
    page,
    "INSERT dbo.CommandLog VALUES(1,N'before error'); THROW 50000, 'Expected journey failure', 1; INSERT dbo.CommandLog VALUES(2,N'after error');",
  );
  expect(response.status()).toBe(400);
  await expect(page.getByRole("alert")).toContainText(
    "Expected journey failure",
  );
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "before error" },
  ]);
});

test("Cancel preserves the first commit, prevents the second and closes the running SQL connection", async ({
  page,
}) => {
  await page
    .getByRole("button", { name: "New query SQL", exact: true })
    .click();
  await page
    .locator(".cm-content")
    .fill(
      "INSERT dbo.CommandLog VALUES(1,N'before cancel'); WAITFOR DELAY '00:01:00'; INSERT dbo.CommandLog VALUES(2,N'after cancel');",
    );
  await page.getByRole("button", { name: /Run SQL/ }).click();
  await expect
    .poll(() => rows(databaseName, "SELECT * FROM dbo.CommandLog"))
    .toEqual([{ Id: 1, Message: "before cancel" }]);
  const sessions =
    "SELECT session_id FROM sys.dm_exec_sessions WHERE database_id=DB_ID() AND program_name=N'ExQL' AND session_id<>@@SPID";
  expect((await rows(databaseName, sessions)).length).toBe(1);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Operation cancelled");
  await expect.poll(() => rows(databaseName, sessions)).toEqual([]);
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "before cancel" },
  ]);
});

async function download(
  page: Page,
  format: string,
  query = false,
  filtered = false,
) {
  await page
    .getByRole("button", {
      name: query ? "Export result" : "Export",
      exact: true,
    })
    .click();
  await page.getByLabel("Format", { exact: true }).selectOption(format);
  if (!query)
    await page
      .getByRole("combobox", { name: "Rows", exact: true })
      .selectOption(filtered ? "filtered" : "all");
  const event = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const file = await event;
  expect(await file.failure()).toBeNull();
  return readFile((await file.path())!, "utf8");
}

test("filter, sort, pagination and table/query exports equal independent SQL across every page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openTable(page);
  await page.getByRole("button", { name: "Add filter", exact: true }).click();
  await page.getByLabel("Filter 1 column").selectOption("Priority");
  await page.getByLabel("Filter 1 operator").selectOption(">=");
  await page.getByLabel("Filter 1 value").fill("3");
  await page
    .getByRole("button", { name: "Apply filters", exact: true })
    .click();
  await page
    .getByTitle("Sort by Id", { exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Sort descending", exact: true })
    .click();
  const expected = await tableRows(
    databaseName,
    "WorkItems",
    "WHERE Priority>=3 ORDER BY Id DESC",
  );
  const visible = () =>
    page
      .locator("tbody tr")
      .evaluateAll((elements) =>
        elements.map((row) =>
          Array.from(row.querySelectorAll('[role="gridcell"]')).map(
            (cell) => cell.textContent,
          ),
        ),
      );
  const grid = expected.map((row) =>
    Object.values(row).map((value) => value ?? "NULL"),
  );
  await expect.poll(visible).toEqual(grid.slice(0, 200));
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await expect.poll(visible).toEqual(grid.slice(200));
  await editCell(page, 0, "Title", "Unsaved edits must not appear in exports");
  for (const filtered of [false, true]) {
    const wire = await tableRows(
      databaseName,
      "WorkItems",
      `${filtered ? "WHERE Priority>=3" : ""} ORDER BY Id DESC`,
    );
    const json = exactJson(await download(page, "json", false, filtered));
    const numeric = ["Id", "Priority", "Estimate"];
    const typed = wire.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          value === null
            ? null
            : numeric.includes(key)
              ? { number: value }
              : key === "Active"
                ? value === "true"
                : value,
        ]),
      ),
    );
    expect(json).toEqual(typed);
    const csv = await download(page, "csv", false, filtered);
    expect(normalizeCsv(csv)).toBe(csvForRows(wire));
  }
  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  const response = await runSql(
    page,
    "UPDATE dbo.WorkItems SET Priority=Priority+1 WHERE Id=1; SELECT Id,Title,Priority,Notes FROM dbo.WorkItems ORDER BY Id;",
  );
  expect(response.ok()).toBe(true);
  const snapshot = await rows(
    databaseName,
    "SELECT Id,Title,Priority,Notes FROM dbo.WorkItems ORDER BY Id",
  );
  await execute(
    databaseName,
    "UPDATE dbo.WorkItems SET Notes=N'changed after snapshot' WHERE Id=1;",
  );
  expect(JSON.parse(await download(page, "json", true))).toEqual(snapshot);
  const queryCsv = await download(page, "csv", true);
  expect(normalizeCsv(queryCsv)).toBe(csvForRows(snapshot));
  expect(
    await rows(databaseName, "SELECT Priority FROM dbo.WorkItems WHERE Id=1"),
  ).toEqual([{ Priority: 2 }]);
});

test("copied table INSERTs and query SELECTs execute independently and reproduce exact values", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await execute(
    databaseName,
    "INSERT dbo.TypeSamples(Id,LargeInteger,ExactDecimal,EventTime,Payload,NullableText,EmptyText) SELECT Id+1,-LargeInteger,-ExactDecimal,EventTime,NULL,N'日本語 æøå ''quoted''',N'nonempty' FROM dbo.TypeSamples;",
  );
  await openTable(page, "TypeSamples");
  await page.getByLabel("Select all rows on page").check();
  await page.getByLabel("Copy format").selectOption("sql");
  await page.getByRole("button", { name: "Copy 2 rows", exact: true }).click();
  const inserts = await page.evaluate(() => navigator.clipboard.readText());
  const expected = await tableRows(databaseName, "TypeSamples");
  expect(inserts).not.toContain("[Derived]");
  await execute(
    databaseName,
    "SELECT * INTO dbo.TypeSamplesCopy FROM dbo.TypeSamples WHERE 1=0; ALTER TABLE dbo.TypeSamplesCopy DROP COLUMN Derived; ALTER TABLE dbo.TypeSamplesCopy ADD Derived AS (Id+1);",
  );
  await execute(
    databaseName,
    inserts.replaceAll("[dbo].[TypeSamples]", "[dbo].[TypeSamplesCopy]"),
  );
  const actual = await tableRows(databaseName, "TypeSamplesCopy");
  expect(actual).toEqual(expected);
  await execute(
    databaseName,
    "SELECT Id,LargeInteger,ExactDecimal,EventTime,Payload,NullableText,EmptyText,CAST(CASE WHEN Id=1 THEN 1 ELSE 0 END AS bit) AS BitFlag INTO dbo.QueryCopySource FROM dbo.TypeSamples;",
  );
  const expectedQuery = await tableRows(databaseName, "QueryCopySource");
  const response = await runSql(
    page,
    "SELECT * FROM dbo.QueryCopySource ORDER BY Id;",
  );
  expect(response.ok()).toBe(true);
  await page.getByLabel("Select all rows on page").check();
  await page.getByLabel("Copy format").selectOption("sql");
  await page.getByRole("button", { name: "Copy 2 rows", exact: true }).click();
  const select = await page.evaluate(() => navigator.clipboard.readText());
  await execute(
    databaseName,
    `SELECT * INTO dbo.CopiedQuery FROM (${select.replace(/;\s*$/, "")}) AS copied;`,
  );
  const copied = await tableRows(databaseName, "CopiedQuery");
  expect(copied).toEqual(expectedQuery);
});

test("staged numeric bit aliases copy as booleans and insert the intended SQL values", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await execute(
    databaseName,
    "CREATE TABLE dbo.BitCopy(Id int NOT NULL PRIMARY KEY, Flag bit NULL); INSERT dbo.BitCopy VALUES(1,0),(2,1),(3,NULL); SELECT * INTO dbo.BitCopyTarget FROM dbo.BitCopy WHERE 1=0;",
  );
  await page
    .getByRole("button", { name: "Refresh database explorer", exact: true })
    .click();
  await openTable(page, "BitCopy");
  await editCell(page, 0, "Flag", "1");
  await editCell(page, 1, "Flag", "0");
  await page.getByLabel("Select all rows on page").check();
  const expected = [
    { Id: 1, Flag: true },
    { Id: 2, Flag: false },
    { Id: 3, Flag: null },
  ];
  await page.getByLabel("Copy format").selectOption("json");
  await page.getByRole("button", { name: "Copy 3 rows", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(
    "Copied 3 rows as JSON.",
  );
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText())),
  ).toEqual(expected);
  await page.getByLabel("Copy format").selectOption("sql");
  await page.getByRole("button", { name: "Copy 3 rows", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Copied 3 rows as SQL.");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  await execute(
    databaseName,
    copied.replaceAll("[dbo].[BitCopy]", "[dbo].[BitCopyTarget]"),
  );
  expect(
    await rows(databaseName, "SELECT * FROM dbo.BitCopyTarget ORDER BY Id"),
  ).toEqual(expected);
  expect(
    await rows(databaseName, "SELECT * FROM dbo.BitCopy ORDER BY Id"),
  ).toEqual([
    { Id: 1, Flag: false },
    { Id: 2, Flag: true },
    { Id: 3, Flag: null },
  ]);
});

test("script folder Play executes the latest disk contents in the current database", async ({
  page,
}) => {
  const directory = resolve("artifacts", `sql-play-${databaseName}`);
  await mkdir(directory, { recursive: true });
  const file = resolve(directory, "mutation.sql");
  await writeFile(file, "INSERT dbo.CommandLog VALUES(1,N'old disk content');");
  await stubFolderPicker(page, { path: directory });
  await page.getByRole("button", { name: "SQL scripts", exact: true }).click();
  await page
    .getByRole("button", { name: "Add script folder", exact: true })
    .click();
  await page.getByRole("button", { name: /^mutation\.sql/ }).click();
  await expect(page.locator(".cm-content")).toHaveText(
    "INSERT dbo.CommandLog VALUES(1,N'old disk content');",
  );
  await writeFile(
    file,
    "INSERT dbo.CommandLog VALUES(2,N'latest disk content');",
  );
  const run = page.waitForResponse((response) =>
    response.url().endsWith("/query"),
  );
  await page
    .getByRole("button", { name: "Run mutation.sql", exact: true })
    .click();
  expect((await run).ok()).toBe(true);
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 2, Message: "latest disk content" },
  ]);
  await writeFile(
    file,
    "SELECT 8 AS FromLinkedScript;\nGO\nTHROW 50000, 'Linked script failure', 1;",
  );
  const failed = page.waitForResponse((response) =>
    response.url().endsWith("/query"),
  );
  await page
    .getByRole("button", { name: "Run mutation.sql", exact: true })
    .click();
  expect((await failed).status()).toBe(200);
  await expect(page.locator('[data-cell="0:0"]')).toHaveText("8");
  await expect(page.getByRole("alert")).toContainText("Linked script failure");
});

test("two workspaces route grid edits and SQL mutations to their own databases", async ({
  page,
}) => {
  const other = await new DisposableDatabase().create();
  try {
    await openTable(page);
    await editCell(page, 0, "Title", "First database");
    await connect(page, other.name);
    await openTable(page);
    await editCell(page, 0, "Title", "Second database");
    await save(page);
    const second = await runSql(
      page,
      "INSERT dbo.CommandLog VALUES(2,N'second workspace');",
    );
    expect(second.ok()).toBe(true);
    await page.getByRole("tab", { name: new RegExp(databaseName) }).click();
    await save(page);
    const first = await runSql(
      page,
      "INSERT dbo.CommandLog VALUES(1,N'first workspace');",
    );
    expect(first.ok()).toBe(true);
    expect(
      await rows(databaseName, "SELECT Title FROM dbo.WorkItems WHERE Id=1"),
    ).toEqual([{ Title: "First database" }]);
    expect(
      await rows(other.name, "SELECT Title FROM dbo.WorkItems WHERE Id=1"),
    ).toEqual([{ Title: "Second database" }]);
    expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
      { Id: 1, Message: "first workspace" },
    ]);
    expect(await rows(other.name, "SELECT * FROM dbo.CommandLog")).toEqual([
      { Id: 2, Message: "second workspace" },
    ]);
  } finally {
    await other.dispose();
  }
});

for (const mode of ["sql", "connectionString"] as const) {
  test(`saved ${mode} profile reconnects with its stored SQL credential`, async ({
    page,
  }) => {
    test.skip(
      !process.env.EXQL_TEST_SQL_USER,
      "Provide EXQL_TEST_SQL_USER/PASSWORD to exercise a real SQL login; CI always provides both.",
    );
    await page
      .getByRole("button", { name: "Add connection", exact: true })
      .click();
    const name = `Stored ${mode}`;
    await page.getByLabel("Connection name", { exact: true }).fill(name);
    const login = {
      username: process.env.EXQL_TEST_SQL_USER!,
      password: process.env.EXQL_TEST_SQL_PASSWORD!,
    };
    if (mode === "sql") {
      await fillConnection(page);
      await page
        .getByRole("combobox", { name: "Authentication", exact: true })
        .selectOption("sql");
      await page.getByLabel("Username", { exact: true }).fill(login.username);
      await page.getByLabel("Password", { exact: true }).fill(login.password);
    } else {
      await page
        .getByLabel("Connection method")
        .selectOption("connectionString");
      await page
        .getByLabel("Connection string", { exact: true })
        .fill(connectionString(databaseName, login));
    }
    await page
      .getByRole("button", { name: "Save & connect", exact: true })
      .click();
    await expect(page.getByRole("tab", { name, exact: true })).toBeVisible();
    await page
      .getByRole("tabpanel")
      .getByRole("button", { name: "Disconnect", exact: true })
      .click();
    await page
      .getByRole("tabpanel")
      .getByRole("button", { name: `Reconnect to ${name}`, exact: true })
      .click();
    const response = await runSql(
      page,
      "INSERT dbo.CommandLog VALUES(1,N'stored credential');",
    );
    expect(response.ok()).toBe(true);
    expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
      { Id: 1, Message: "stored credential" },
    ]);
  });
}
