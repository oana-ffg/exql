import { editedTypeValues } from "../support/type-values";
import { csvForRows, exactJson, normalizeCsv } from "../support/exports";
import {
  connection,
  databaseName,
  execute,
  rows,
  tableRows,
} from "../support/database";
import { test, expect } from "../support/fixtures";
import type { APIRequestContext } from "@playwright/test";
import type {
  GridResult,
  Session,
  TableRequest,
  TableStructure,
  QueryResponse,
} from "../../src/types";

const headers = { "X-Exql-Client": "1" };
const tableRequest = (table = "WorkItems"): TableRequest => ({
  schema: "dbo",
  table,
  filters: [],
  match: "all",
  sort: null,
  descending: false,
  offset: 0,
  limit: 200,
});
let session: Session;
let api: APIRequestContext;
const url = (path: string) => `/api/sessions/${session.id}${path}`;
test.beforeEach(async ({ playwright, baseURL }) => {
  api = await playwright.request.newContext({
    baseURL,
    extraHTTPHeaders: headers,
  });
  const response = await api.post("/api/connect", { data: connection });
  expect(response.ok(), await response.text()).toBeTruthy();
  session = await response.json();
});
test.afterEach(async () => {
  if (session) await api.delete(url(""));
  await api?.dispose();
});
async function page(body = tableRequest()): Promise<GridResult> {
  const response = await api.post(url("/table"), { data: body });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}
async function query(sql: string): Promise<QueryResponse> {
  const response = await api.post(url("/query"), { data: { sql } });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}
test("table pages describe their foreign keys, including composite ones", async () => {
  const assignments = await page({
    ...tableRequest(),
    table: "Assignments",
    sort: null,
  });
  expect(assignments.foreignKeys).toEqual(
    expect.arrayContaining([
      {
        referencedSchema: "dbo",
        referencedTable: "WorkItems",
        columns: [{ column: "WorkItemId", referencedColumn: "Id" }],
      },
      {
        referencedSchema: "ref",
        referencedTable: "Countries",
        columns: [{ column: "Country", referencedColumn: "Code" }],
      },
      {
        referencedSchema: "dbo",
        referencedTable: "Regions",
        columns: [
          { column: "Country", referencedColumn: "Country" },
          { column: "RegionCode", referencedColumn: "Code" },
        ],
      },
    ]),
  );
  expect(assignments.foreignKeys).toHaveLength(3);
  expect((await page({ ...tableRequest(), sort: null })).foreignKeys).toEqual(
    [],
  );
});
test("a sql_variant key offers no navigation, because text cannot find its row", async () => {
  await query(`
    CREATE TABLE dbo.VariantParents (Id sql_variant NOT NULL PRIMARY KEY);
    CREATE TABLE dbo.VariantChildren (
      Id int NOT NULL PRIMARY KEY,
      ParentId sql_variant NULL REFERENCES dbo.VariantParents(Id)
    );`);
  const children = await page({
    ...tableRequest("VariantChildren"),
    sort: null,
  });
  expect(children.foreignKeys).toEqual([]);
});
test("text filters and edits keep characters the database default cannot encode", async () => {
  // A UTF-8 column holds these, but the database default's code page may not.
  await query(`
    CREATE TABLE dbo.CollatedKeys (
      Id int NOT NULL PRIMARY KEY,
      Code varchar(20) COLLATE Latin1_General_100_CI_AS_SC_UTF8 NOT NULL
    );
    INSERT dbo.CollatedKeys VALUES (1, N'\u6f22\u5b57'), (2, N'??');`);
  const request = tableRequest("CollatedKeys");
  const found = await page({
    ...request,
    filters: [{ column: "Code", operator: "=", value: "\u6f22\u5b57" }],
  });
  expect(found.rows).toEqual([["1", "\u6f22\u5b57"]]);
  const edit = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "CollatedKeys",
      rows: [
        {
          original: { Id: "2", Code: "??" },
          changes: [{ column: "Code", value: "\u03b1\u03b2" }],
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  const saved = await page({
    ...request,
    filters: [{ column: "Id", operator: "=", value: "2" }],
  });
  expect(saved.rows).toEqual([["2", "\u03b1\u03b2"]]);
});
test("real catalog, pagination and complete table exports", async () => {
  expect(session.catalog).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "WorkItems" }),
      expect.objectContaining({ name: "OpenWorkItems", kind: "view" }),
    ]),
  );
  const expected = await tableRows(databaseName, "WorkItems");
  const first = await page();
  expect(first.rows).toEqual(expected.slice(0, 200).map(Object.values));
  expect(first.rows).toHaveLength(200);
  expect(first.hasMore).toBe(true);
  expect([first.total, first.tableTotal]).toEqual([245, 245]);
  expect(first.countTimedOut).toBe(false);
  const second = await page({ ...tableRequest(), offset: 200 });
  expect(second.rows).toHaveLength(45);
  expect(second.rows).toEqual(expected.slice(200).map(Object.values));
  expect(second.hasMore).toBe(false);
  expect([second.total, second.tableTotal]).toEqual([245, 245]);
  const json = await api.post(url("/export"), {
    data: { table: tableRequest(), format: "json" },
  });
  expect((await json.json()).length).toBe(245);
  const csv = await api.post(url("/export"), {
    data: { table: tableRequest(), format: "csv" },
  });
  expect(await csv.text()).toContain("Pagination fixture 240");
  const view = await page(tableRequest("OpenWorkItems"));
  expect(view.columns.every((column) => !column.editable)).toBe(true);
  expect([view.total, view.tableTotal]).toEqual([3, 3]);
});
test("an empty table counts no rows", async () => {
  await query("CREATE TABLE dbo.EmptyCounts (Id int NOT NULL PRIMARY KEY);");
  const empty = await page(tableRequest("EmptyCounts"));
  expect(empty.rows).toEqual([]);
  expect([empty.total, empty.tableTotal]).toEqual([0, 0]);
});
test("AND, OR, NULL, parameterized values and rejected identifiers", async () => {
  const filtered = await page({
    ...tableRequest(),
    filters: [
      { column: "Status", operator: "=", value: "Open" },
      { column: "Priority", operator: "=", value: "1" },
    ],
  });
  expect(filtered.rows).toHaveLength(1);
  expect([filtered.total, filtered.tableTotal]).toEqual([1, 245]);
  expect(filtered.countTimedOut).toBe(false);
  const any = await page({
    ...tableRequest(),
    match: "any",
    filters: [
      { column: "Status", operator: "=", value: "Done" },
      { column: "Priority", operator: "=", value: "3" },
    ],
  });
  expect(any.rows).toHaveLength(2);
  expect([any.total, any.tableTotal]).toEqual([2, 245]);
  const nulls = await page({
    ...tableRequest(),
    filters: [{ column: "Estimate", operator: "is null", value: "" }],
  });
  expect(nulls.rows).toHaveLength(1);
  const escaped = await page({
    ...tableRequest(),
    filters: [{ column: "Title", operator: "contains", value: "%" }],
  });
  expect(escaped.rows).toHaveLength(0);
  expect([escaped.total, escaped.tableTotal]).toEqual([0, 245]);
  const injection = await page({
    ...tableRequest(),
    filters: [{ column: "Status", operator: "=", value: "Open' OR 1=1--" }],
  });
  expect(injection.rows).toHaveLength(0);
  const bad = await api.post(url("/table"), {
    data: { ...tableRequest(), sort: "Id]; DROP TABLE x;--" },
  });
  expect(bad.status()).toBe(400);
});
test("exact SQL values survive the grid and exports", async () => {
  const unicode = await page({
    ...tableRequest(),
    filters: [{ column: "Id", operator: "=", value: "4" }],
  });
  expect(unicode.rows[0][1]).toBe("Unicode round trip — æøå 日本語");
  const data = await page(tableRequest("TypeSamples"));
  expect(data.rows[0]).toEqual(
    expect.arrayContaining([
      "9223372036854775807",
      "12345678901234567890.123456789012345678",
      "2026-09-08T12:34:56.1234567+02:00",
      "0x00FF1080",
      null,
      "",
    ]),
  );
  const output = await api.post(url("/export"), {
    data: { table: tableRequest("TypeSamples"), format: "json" },
  });
  const text = await output.text();
  expect(text).toContain("9223372036854775807");
  expect(text).toContain("12345678901234567890.123456789012345678");
  expect(
    data.columns.find((column) => column.name === "Derived")?.generated,
  ).toBe(true);
});
test("edits commit atomically and stale writes roll back the entire batch", async () => {
  const independentBefore = await tableRows(databaseName, "WorkItems");
  const originalPage = await page();
  const original = (row: number) =>
    Object.fromEntries(
      originalPage.columns.map((column, i) => [
        column.name,
        originalPage.rows[row][i],
      ]),
    );
  const before = original(0);
  const other = original(1);
  const edit = (
    original: Record<string, string | null>,
    value: string | null,
  ) => ({ original, changes: [{ column: "Notes", value }] });
  {
    const changed = await api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: "WorkItems",
        rows: [edit(before, "Test edit æøå ' \"\nline")],
      },
    });
    expect(changed.status(), await changed.text()).toBe(200);
    const conflict = await api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: "WorkItems",
        rows: [edit(other, "Must roll back"), edit(before, "Stale edit")],
      },
    });
    expect(conflict.status()).toBe(409);
    const independentAfter = await tableRows(databaseName, "WorkItems");
    expect(independentAfter[0].Notes).toBe("Test edit æøå ' \"\nline");
    expect(independentAfter[1]).toEqual(independentBefore[1]);
    const current = await page();
    const index = current.columns.findIndex(
      (column) => column.name === "Notes",
    );
    expect(current.rows[0][index]).toBe("Test edit æøå ' \"\nline");
    expect(current.rows[1][index]).toBe(other.Notes);
    const refreshed = Object.fromEntries(
      current.columns.map((column, i) => [column.name, current.rows[0][i]]),
    );
    const nulled = await api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: "WorkItems",
        rows: [edit(refreshed, null)],
      },
    });
    expect(nulled.status(), await nulled.text()).toBe(200);
    expect((await page()).rows[0][index]).toBeNull();
  }
});
test("legacy date values survive an edit round trip through SQL Server", async () => {
  const request = tableRequest("TypeSamples");
  const before = await page(request);
  const row = (grid: GridResult) =>
    Object.fromEntries(
      grid.columns.map((column, i) => [column.name, grid.rows[0][i]]),
    );
  const original = row(before);
  expect(original.LegacyDateTime).toBe("2026-09-08T12:34:56.123");
  expect(original.LegacyMinuteTime).toBe("2026-09-08T12:34:00.000");
  expect(original.CalendarDate).toBe("2026-09-08");
  async function edit(
    current: Record<string, string | null>,
    value: string | null,
  ) {
    return api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: "TypeSamples",
        rows: [
          { original: current, changes: [{ column: "EmptyText", value }] },
        ],
      },
    });
  }
  {
    // Optimistic concurrency uses all original values, including both legacy
    // date types. An over-precise string fails SQL datetime conversion here.
    const changed = await edit(original, "Legacy date round trip");
    expect(changed.status(), await changed.text()).toBe(200);
    const current = row(await page(request));
    expect(current.EmptyText).toBe("Legacy date round trip");
    expect(current.LegacyDateTime).toBe(original.LegacyDateTime);
    expect(current.LegacyMinuteTime).toBe(original.LegacyMinuteTime);
    expect(current.CalendarDate).toBe(original.CalendarDate);
  }
});
test("query results support multiple sets, pagination and export without re-execution", async () => {
  const before = await page({
    ...tableRequest(),
    filters: [{ column: "Id", operator: "=", value: "3" }],
  });
  const priority =
    before.rows[0][
      before.columns.findIndex((column) => column.name === "Priority")
    ]!;
  {
    const response = await query(
      "UPDATE dbo.WorkItems SET Priority=Priority+1 WHERE Id=3; SELECT * FROM dbo.WorkItems ORDER BY Id; SELECT 1 AS Same, 2 AS Same, 3;",
    );
    expect(response.results).toHaveLength(2);
    expect(response.results[0].rowCount).toBe(245);
    expect(response.results[1].columns.map((column) => column.name)).toEqual([
      "Same",
      "Same (2)",
      "Column 3",
    ]);
    const resultPage = await api.get(
      url(`/results/${response.results[0].id}?offset=200`),
    );
    expect((await resultPage.json()).rows).toHaveLength(45);
    const exported = await api.post(url("/export"), {
      data: { resultId: response.results[0].id, format: "json" },
    });
    expect((await exported.json()).length).toBe(245);
    const current = await page({
      ...tableRequest(),
      filters: [{ column: "Id", operator: "=", value: "3" }],
    });
    expect(
      current.rows[0][
        current.columns.findIndex((column) => column.name === "Priority")
      ],
    ).toBe(String(Number(priority) + 1));
  }
});
test("the loopback API rejects cross-origin and missing-header requests", async () => {
  expect(
    (
      await api.get("/api/profiles", { headers: { "X-Exql-Client": "" } })
    ).status(),
  ).toBe(403);
  expect(
    (
      await api.get("/api/profiles", {
        headers: { Origin: "https://untrusted.example" },
      })
    ).status(),
  ).toBe(403);
});

test("external changes conflict and roll back every row through an independent SQL observer", async () => {
  const before = await page();
  const original = (index: number) =>
    Object.fromEntries(
      before.columns.map((column, i) => [column.name, before.rows[index][i]]),
    );
  await execute(
    databaseName,
    "UPDATE dbo.WorkItems SET Notes=N'External writer' WHERE Id=2;",
  );
  const expected = await tableRows(databaseName, "WorkItems");
  const response = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "WorkItems",
      rows: [
        {
          original: original(0),
          changes: [{ column: "Notes", value: "Must roll back" }],
        },
        {
          original: original(1),
          changes: [{ column: "Title", value: "Stale write" }],
        },
      ],
    },
  });
  expect(response.status(), await response.text()).toBe(409);
  expect(await tableRows(databaseName, "WorkItems")).toEqual(expected);
});

test("every editable fixture type commits exact values to SQL Server", async () => {
  const before = await page(tableRequest("TypeSamples"));
  const original = Object.fromEntries(
    before.columns.map((column, i) => [column.name, before.rows[0][i]]),
  );
  const values = editedTypeValues;
  const response = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "TypeSamples",
      rows: [
        {
          original,
          changes: Object.entries(values).map(([column, value]) => ({
            column,
            value,
          })),
        },
      ],
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  const [actual] = await tableRows(databaseName, "TypeSamples");
  expect(actual).toMatchObject(values);
  expect(actual.Derived).toBe("3");
});

test("PK-less tables, views and generated columns reject edits", async () => {
  for (const name of ["NoPrimaryKey", "OpenWorkItems"]) {
    const data = await page(tableRequest(name));
    expect(data.columns.every((column) => !column.editable)).toBe(true);
    const response = await api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: name,
        rows: [
          {
            original: Object.fromEntries(
              data.columns.map((column, i) => [column.name, data.rows[0][i]]),
            ),
            changes: [{ column: data.columns[0].name, value: "2" }],
          },
        ],
      },
    });
    expect(response.status()).toBe(400);
  }
  for (const [name, generated] of [
    ["WorkItems", ["Id", "Version"]],
    ["TypeSamples", ["Derived"]],
  ] as const) {
    const data = await page(tableRequest(name));
    for (const column of generated) {
      expect(
        data.columns.find((candidate) => candidate.name === column)?.editable,
      ).toBe(false);
      const response = await api.post(url("/edit"), {
        data: {
          schema: "dbo",
          table: name,
          rows: [
            {
              original: Object.fromEntries(
                data.columns.map((column, i) => [column.name, data.rows[0][i]]),
              ),
              changes: [{ column, value: "2" }],
            },
          ],
        },
      });
      expect(response.status()).toBe(400);
    }
  }
});

test("SQL batches commit INSERT, UPDATE, DELETE and preserve earlier commits after an error", async () => {
  await query(
    "INSERT dbo.CommandLog VALUES(1,N'inserted'),(2,N'delete me'); UPDATE dbo.CommandLog SET Message=N'updated' WHERE Id=1; DELETE dbo.CommandLog WHERE Id=2;",
  );
  expect(
    await rows(databaseName, "SELECT * FROM dbo.CommandLog ORDER BY Id"),
  ).toEqual([{ Id: 1, Message: "updated" }]);
  const response = await api.post(url("/query"), {
    data: {
      sql: "INSERT dbo.CommandLog VALUES(3,N'before error'); THROW 50000, 'Journey error', 1; INSERT dbo.CommandLog VALUES(4,N'after error');",
    },
  });
  expect(response.status()).toBe(400);
  expect(
    await rows(databaseName, "SELECT * FROM dbo.CommandLog ORDER BY Id"),
  ).toEqual([
    { Id: 1, Message: "updated" },
    { Id: 3, Message: "before error" },
  ]);
});

test("GO permits CREATE PROCEDURE as the first statement in its batch", async () => {
  const response = await query(
    "SELECT 1 AS BeforeProcedure;\r\nGO\r\nCREATE PROCEDURE dbo.GoJourney AS SELECT 42 AS Answer;\r\nGO\r\nEXEC dbo.GoJourney;",
  );
  expect(response.results.map((result) => result.page.rows)).toEqual([
    [["1"]],
    [["42"]],
  ]);
  expect(response.recordsAffected).toBe(-1);
  expect(
    await rows(databaseName, "SELECT OBJECT_ID(N'dbo.GoJourney', N'P') AS Id"),
  ).toEqual([{ Id: expect.any(Number) }]);
});

test("GO preserves temporary tables and SET options, repeats inserts and accumulates results and messages", async () => {
  const response = await query(`SET NOCOUNT OFF;
SET DATEFIRST 3;
CREATE TABLE #GoJourney (Id int IDENTITY, Value int);
PRINT 'created';
GO
INSERT #GoJourney (Value) VALUES (7);
PRINT 'inserted';
SELECT Id FROM #GoJourney ORDER BY Id;
go 3 /* repeat the preceding batch */ -- three inserts
SELECT COUNT(*) AS Total, @@DATEFIRST AS FirstDay FROM #GoJourney;
PRINT 'finished';`);
  expect(response.recordsAffected).toBe(3);
  expect(response.results.map((result) => result.page.rows)).toEqual([
    [["1"]],
    [["1"], ["2"]],
    [["1"], ["2"], ["3"]],
    [["3", "3"]],
  ]);
  expect(response.messages).toEqual([
    "created",
    "inserted",
    "inserted",
    "inserted",
    "finished",
  ]);
});

test("GO preserves open transactions and USE on the same connection", async () => {
  const response = await query(`BEGIN TRANSACTION;
INSERT dbo.CommandLog VALUES (1,N'across batches');
GO
SELECT @@TRANCOUNT AS OpenTransactions;
COMMIT;
USE tempdb;
GO
SELECT DB_NAME() AS CurrentDatabase;
USE [${databaseName}];
GO
SELECT Message FROM dbo.CommandLog WHERE Id=1;`);
  expect(response.results.map((result) => result.page.rows)).toEqual([
    [["1"]],
    [["tempdb"]],
    [["across batches"]],
  ]);
  expect(response.recordsAffected).toBe(1);
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "across batches" },
  ]);
});

test("GO failure identifies the script line, stops later batches and keeps completed results and messages", async () => {
  const previous = await query("SELECT 99 AS PreviousResult;");
  const response = await api.post(url("/query"), {
    data: {
      sql: "INSERT dbo.CommandLog VALUES(1,N'before error'); PRINT 'before failure';\r\nSELECT Id FROM dbo.WorkItems ORDER BY Id;\r\nGO\r\n\r\nTHROW 50000, 'GO journey error', 1;\r\nGO\r\nINSERT dbo.CommandLog VALUES(2,N'after error');",
    },
  });
  expect(response.status()).toBe(200);
  const { error, results, messages, recordsAffected }: QueryResponse =
    await response.json();
  expect(error).toBe(
    "Stopped at batch 2 of 3, script line 5. Any changes committed before the error remain. SQL Server error: GO journey error",
  );
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "before error" },
  ]);
  expect(messages).toEqual(["before failure"]);
  expect(recordsAffected).toBe(1);
  expect(results).toHaveLength(1);
  expect(results[0].rowCount).toBe(245);
  expect(results[0].page.rows[0]).toEqual(["1"]);
  const nextPage = await api.get(url(`/results/${results[0].id}?offset=200`));
  expect(nextPage.ok(), await nextPage.text()).toBe(true);
  expect((await nextPage.json()).rows).toHaveLength(45);
  const exported = await api.post(url("/export"), {
    data: { resultId: results[0].id, format: "json" },
  });
  expect(exported.ok(), await exported.text()).toBe(true);
  expect(await exported.json()).toHaveLength(245);
  const expired = await api.get(
    url(`/results/${previous.results[0].id}?offset=0`),
  );
  expect(expired.status()).toBe(404);
});

test("GO validates every count before running any batch and rejects separator-only scripts", async () => {
  for (const count of ["0", "2147483648"]) {
    const response = await api.post(url("/query"), {
      data: {
        sql: `INSERT dbo.CommandLog VALUES(1,N'must not run');\nGO\nSELECT 1;\nGO ${count}`,
      },
    });
    expect(response.status()).toBe(400);
    expect((await response.json()).error).toContain("GO count on line 4");
    expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual(
      [],
    );
  }
  const empty = await api.post(url("/query"), { data: { sql: "GO" } });
  expect(empty.status()).toBe(400);
  expect(await empty.json()).toEqual({ error: "Enter SQL to run." });
});

test("result set limits apply across GO batches and repetitions", async () => {
  const thirty = await query("SELECT 1 AS Value;\nGO 30");
  expect(thirty.results).toHaveLength(30);
  expect(thirty.recordsAffected).toBe(-1);
  expect(thirty.error).toBeNull();
  for (const sql of [
    "SELECT 1;\nGO 31",
    "SELECT 1;\nGO 20\nSELECT 2;\nGO 11",
  ]) {
    const response = await api.post(url("/query"), { data: { sql } });
    expect(response.status()).toBe(200);
    const partial: QueryResponse = await response.json();
    expect(partial.error).toContain("at most 30 result sets");
    expect(partial.results).toHaveLength(30);
    expect(partial.results[29].page.rows).toEqual([
      [sql.includes("SELECT 2") ? "2" : "1"],
    ]);
  }
});

test("reaching the result set limit stops the rest of the batch at once", async () => {
  const started = Date.now();
  const response = await api.post(url("/query"), {
    data: {
      // Small results stay in SQL Server's output buffer until it fills or the batch ends.
      // NOWAIT sends them now, so ExQL meets the 31st while the server is still waiting.
      sql:
        "SELECT 1 AS Value;\n".repeat(31) +
        "RAISERROR('', 0, 1) WITH NOWAIT;\nWAITFOR DELAY '00:00:30';\nINSERT dbo.CommandLog VALUES (1, N'after the limit');",
    },
  });
  expect(response.status()).toBe(200);
  const partial: QueryResponse = await response.json();
  expect(partial.error).toContain("at most 30 result sets");
  expect(partial.results).toHaveLength(30);
  // Draining the reader instead would wait out the delay and then insert.
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([]);
});

test("a failed GO repetition stops further repetitions and batches", async () => {
  const response = await api.post(url("/query"), {
    data: {
      sql: "SELECT 1;\nGO\nINSERT dbo.CommandLog VALUES(1,N'first repetition');\nGO 3\nINSERT dbo.CommandLog VALUES(2,N'must not run');",
    },
  });
  expect(response.status()).toBe(200);
  const { error } = await response.json();
  expect(error).toContain(
    "Stopped at batch 2 of 3 (execution 2 of 3), script line 3.",
  );
  expect(error).toContain("PRIMARY KEY");
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "first repetition" },
  ]);
});

test("a failed repetition of a lone batch reports the execution", async () => {
  const response = await api.post(url("/query"), {
    data: { sql: "INSERT dbo.CommandLog VALUES(1,N'first run');\nGO 3" },
  });
  expect(response.status()).toBe(200);
  const { error } = await response.json();
  expect(error).toContain(
    "Stopped at batch 1 of 1 (execution 2 of 3), script line 1.",
  );
  expect(error).toContain("Any changes committed before the error remain.");
  expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
    { Id: 1, Message: "first run" },
  ]);
});

test("an error inside a procedure reports the procedure line, not a script line", async () => {
  const response = await api.post(url("/query"), {
    data: {
      sql: "CREATE PROCEDURE dbo.GoFails AS\nSELECT 1;\nSELECT 2;\nTHROW 50000, 'inside procedure', 1;\nGO\nEXEC dbo.GoFails;",
    },
  });
  expect(response.status()).toBe(200);
  expect((await response.json()).error).toBe(
    "Stopped at batch 2 of 2, starting on script line 6, at line 4 of dbo.GoFails. Any changes committed before the error remain. SQL Server error: inside procedure",
  );
});

test("single batch SQL errors remain plain and zero affected rows remain visible", async () => {
  const previous = await query("SELECT 99 AS PreviousResult;");
  const response = await api.post(url("/query"), {
    data: { sql: "THROW 50000, 'Plain SQL error', 1;" },
  });
  expect(response.status()).toBe(400);
  expect(await response.json()).toEqual({ error: "Plain SQL error" });
  const preserved = await api.get(
    url(`/results/${previous.results[0].id}?offset=0`),
  );
  expect(preserved.ok(), await preserved.text()).toBe(true);
  expect((await preserved.json()).rows).toEqual([["99"]]);
  const result = await query(
    "SELECT 1;\nGO\nUPDATE dbo.CommandLog SET Message=N'no match' WHERE Id=1;\nGO\nSELECT 2;",
  );
  expect(result.recordsAffected).toBe(0);
});

test("a single batch keeps completed results with the plain SQL error", async () => {
  for (const select of ["SELECT 1 AS Value", "SELECT 1 AS Value WHERE 1=0"]) {
    const response = await query(
      `${select}; THROW 50000, 'Single batch error', 1;`,
    );
    expect(response.error).toBe("Single batch error");
    expect(response.results).toHaveLength(1);
    expect(response.results[0].page.rows).toEqual(
      select.includes("WHERE") ? [] : [["1"]],
    );
  }
});

test("an error while reading a result discards that incomplete result", async () => {
  const response = await query(
    "SELECT 7 AS Complete; SELECT 1/(245-Id) AS Incomplete FROM dbo.WorkItems;",
  );
  expect(response.error).toContain("Divide by zero");
  expect(response.results).toHaveLength(1);
  expect(response.results[0].page.rows).toEqual([["7"]]);
  const stored = await api.get(
    url(`/results/${response.results[0].id}?offset=0`),
  );
  expect(stored.ok(), await stored.text()).toBe(true);
  expect((await stored.json()).rows).toEqual([["7"]]);
});

test("messages and zero affected rows each qualify as partial output", async () => {
  const printed = await query(
    "PRINT 'before error'; THROW 50000, 'Print error', 1;",
  );
  expect(printed.results).toEqual([]);
  expect(printed.messages).toEqual(["before error"]);
  expect(printed.error).toBe("Print error");
  const updated = await query(
    "UPDATE dbo.CommandLog SET Message=N'no match' WHERE Id=1;\nGO\nTHROW 50000, 'Update error', 1;",
  );
  expect(updated.results).toEqual([]);
  expect(updated.recordsAffected).toBe(0);
  expect(updated.error).toContain("Update error");
  const sameBatch = await query(
    "UPDATE dbo.CommandLog SET Message=N'no match' WHERE Id=1; SELECT 1 AS Value; THROW 50000, 'Same batch update error', 1;",
  );
  expect(sameBatch.recordsAffected).toBe(0);
  expect(sameBatch.results[0].page.rows).toEqual([["1"]]);
  expect(sameBatch.error).toBe("Same batch update error");
});

test("filtered table exports and query snapshots match independent SQL across pages", async () => {
  test.setTimeout(120_000);
  const request: TableRequest = {
    ...tableRequest(),
    sort: "Id",
    descending: true,
    filters: [{ column: "Priority", operator: ">=", value: "3" }],
  };
  const expected = await tableRows(
    databaseName,
    "WorkItems",
    "WHERE Priority>=3 ORDER BY Id DESC",
  );
  const first = await page(request);
  expect(first.rows).toEqual(expected.slice(0, 200).map(Object.values));
  expect([first.total, first.tableTotal, first.countTimedOut]).toEqual([
    expected.length,
    245,
    false,
  ]);
  const second = await page({ ...request, offset: 200 });
  expect(second.rows).toEqual(expected.slice(200).map(Object.values));
  expect([second.total, second.tableTotal, second.countTimedOut]).toEqual([
    expected.length,
    245,
    false,
  ]);
  const typed = (records: Record<string, string | null>[], numeric: string[]) =>
    records.map((row) =>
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
  for (const format of ["csv", "json"]) {
    const response = await api.post(url("/export"), {
      data: { table: request, format },
    });
    expect(response.ok(), await response.text()).toBe(true);
    const text = await response.text();
    if (format === "csv") expect(normalizeCsv(text)).toBe(csvForRows(expected));
    else
      expect(exactJson(text)).toEqual(
        typed(expected, ["Id", "Priority", "Estimate"]),
      );
  }
  const exact = await tableRows(databaseName, "TypeSamples");
  const exported = await api.post(url("/export"), {
    data: { table: tableRequest("TypeSamples"), format: "json" },
  });
  expect(exactJson(await exported.text())).toEqual(
    typed(exact, ["Id", "LargeInteger", "ExactDecimal", "Derived", "Amount"]),
  );
  const response = await query(
    "UPDATE dbo.WorkItems SET Priority=Priority+1 WHERE Id=1; SELECT * FROM dbo.WorkItems ORDER BY Id;",
  );
  const snapshot = await tableRows(databaseName, "WorkItems");
  await execute(
    databaseName,
    "UPDATE dbo.WorkItems SET Notes=N'after snapshot' WHERE Id=1;",
  );
  for (const format of ["csv", "json"]) {
    const output = await api.post(url("/export"), {
      data: { resultId: response.results[0].id, format },
    });
    const text = await output.text();
    expect(output.ok(), text).toBe(true);
    if (format === "csv") expect(normalizeCsv(text)).toBe(csvForRows(snapshot));
    else
      expect(exactJson(text)).toEqual(
        typed(snapshot, ["Id", "Priority", "Estimate"]),
      );
  }
  expect(
    await rows(databaseName, "SELECT Priority FROM dbo.WorkItems WHERE Id=1"),
  ).toEqual([{ Priority: 2 }]);
});

test("aborting a query preserves earlier commits and closes its SQL connection", async ({
  baseURL,
}) => {
  const abort = new AbortController();
  const running = fetch(`${baseURL}${url("/query")}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      sql: "INSERT dbo.CommandLog VALUES(1,N'before cancel');\nGO\nWAITFOR DELAY '00:01:00';\nGO\nINSERT dbo.CommandLog VALUES(2,N'after cancel');",
    }),
    signal: abort.signal,
  }).then(
    () => {
      throw new Error("Long query completed before cancellation.");
    },
    (error: Error) => error,
  );
  try {
    await expect
      .poll(() => rows(databaseName, "SELECT * FROM dbo.CommandLog"))
      .toEqual([{ Id: 1, Message: "before cancel" }]);
    const sessions =
      "SELECT session_id FROM sys.dm_exec_sessions WHERE database_id=DB_ID() AND program_name=N'ExQL' AND session_id<>@@SPID";
    expect((await rows(databaseName, sessions)).length).toBe(1);
    abort.abort();
    expect((await running).name).toBe("AbortError");
    await expect.poll(() => rows(databaseName, sessions)).toEqual([]);
    expect(await rows(databaseName, "SELECT * FROM dbo.CommandLog")).toEqual([
      { Id: 1, Message: "before cancel" },
    ]);
  } finally {
    abort.abort();
    await running;
  }
});

async function structure(table: string, schema = "dbo") {
  const response = await api.post(url("/structure"), {
    data: { schema, table },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return (await response.json()) as TableStructure;
}
test("structure shows declared types, column details and extended properties", async () => {
  const workItems = await structure("WorkItems");
  expect(workItems.properties).toEqual([
    { name: "MS_Description", value: "Work tracked by the team." },
  ]);
  const byName = new Map(
    workItems.columns.map((column) => [column.name, column]),
  );
  expect(workItems.columns.map((column) => column.name)).toEqual([
    "Id",
    "Title",
    "Status",
    "Priority",
    "Estimate",
    "Active",
    "Notes",
    "CreatedAt",
    "Version",
  ]);
  expect(byName.get("Id")).toEqual({
    name: "Id",
    type: "int",
    nullable: false,
    primaryKey: true,
    identity: "IDENTITY(1,1)",
    default: null,
    computed: null,
    collation: null,
    properties: [],
  });
  expect(byName.get("Title")).toMatchObject({
    type: "nvarchar(200)",
    nullable: false,
    primaryKey: false,
    collation: expect.any(String),
    properties: [
      { name: "MS_Description", value: "Short summary \u2014 shown in lists." },
    ],
  });
  expect(byName.get("Status")?.properties).toEqual([
    { name: "Owner", value: "Planning" },
  ]);
  expect(byName.get("Estimate")).toMatchObject({
    type: "decimal(18,2)",
    nullable: true,
  });
  expect(byName.get("Notes")?.type).toBe("nvarchar(max)");
  expect(byName.get("CreatedAt")).toMatchObject({
    type: "datetime2(7)",
    default: "(sysutcdatetime())",
  });
  expect(byName.get("Version")?.type).toBe("timestamp");
  expect(
    (await structure("TypeSamples")).columns.find(
      (column) => column.name === "Derived",
    ),
  ).toMatchObject({ type: "int", computed: "([Id]+(1))" });

  await execute(
    databaseName,
    "CREATE TYPE dbo.PhoneNumber FROM nvarchar(20) NULL;",
  );
  await execute(
    databaseName,
    `CREATE XML SCHEMA COLLECTION dbo.Notes AS N'<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="note" type="xs:string"/></xs:schema>';`,
  );
  await execute(
    databaseName,
    `CREATE TABLE dbo.Declared (
       Code char(2) NOT NULL, Label varchar(50) NULL, Body varchar(max) NULL, Wide nchar(10) NULL,
       Hash binary(16) NULL, Blob varbinary(max) NULL, Ratio numeric(5,0) NULL, Precise decimal(38,18) NULL,
       Stamp datetime2(3) NULL, Clock time(0) NULL, Zoned datetimeoffset(2) NULL, Approximate float NULL,
       Small real NULL, Doc xml NULL, Typed xml(DOCUMENT dbo.Notes) NULL, Phone dbo.PhoneNumber,
       ObjectName sysname NULL, Node hierarchyid NULL, Place geography NULL,
       Total AS (Ratio + Ratio) PERSISTED, Code2 char(2) COLLATE Latin1_General_BIN2 NULL,
       CONSTRAINT PK_Declared PRIMARY KEY (Code));
     EXEC sys.sp_addextendedproperty N'Revision', 3, N'SCHEMA', N'dbo', N'TABLE', N'Declared', N'COLUMN', N'Label';
     EXEC sys.sp_addextendedproperty N'MS_Description', N'', N'SCHEMA', N'dbo', N'TABLE', N'Declared', N'COLUMN', N'Label';
     EXEC sys.sp_addextendedproperty N'Largest', 12345678901234567890123456789012345678, N'SCHEMA', N'dbo', N'TABLE', N'Declared', N'COLUMN', N'Label';`,
  );
  const declared = await structure("Declared");
  expect(
    Object.fromEntries(
      declared.columns.map((column) => [column.name, column.type]),
    ),
  ).toEqual({
    Code: "char(2)",
    Label: "varchar(50)",
    Body: "varchar(max)",
    Wide: "nchar(10)",
    Hash: "binary(16)",
    Blob: "varbinary(max)",
    Ratio: "numeric(5,0)",
    Precise: "decimal(38,18)",
    Stamp: "datetime2(3)",
    Clock: "time(0)",
    Zoned: "datetimeoffset(2)",
    Approximate: "float",
    Small: "real",
    Doc: "xml",
    Typed: "xml(DOCUMENT dbo.Notes)",
    Phone: "dbo.PhoneNumber (nvarchar(20))",
    ObjectName: "sysname (nvarchar(128))",
    Node: "hierarchyid",
    Place: "geography",
    Total: "numeric(6,0)",
    Code2: "char(2)",
  });
  const label = declared.columns.find((column) => column.name === "Label");
  // Ordered by name; non-text values, beyond .NET decimal too, and an empty description all survive.
  expect(label?.properties).toEqual([
    { name: "Largest", value: "12345678901234567890123456789012345678" },
    { name: "MS_Description", value: "" },
    { name: "Revision", value: "3" },
  ]);
  expect(
    declared.columns.find((column) => column.name === "Total")?.computed,
  ).toBe("([Ratio]+[Ratio]) PERSISTED");
  expect(
    declared.columns.find((column) => column.name === "Code2")?.collation,
  ).toBe("Latin1_General_BIN2");
  expect(declared.properties).toEqual([]);

  const view = await structure("OpenWorkItems");
  expect(view.columns.map((column) => [column.name, column.type])).toEqual([
    ["Id", "int"],
    ["Title", "nvarchar(200)"],
    ["Status", "nvarchar(30)"],
    ["Priority", "int"],
  ]);
  const missing = await api.post(url("/structure"), {
    data: { schema: "dbo", table: "DoesNotExist" },
  });
  expect(missing.status()).toBe(404);
});
test("structure shows vector dimensions on SQL Server 2025 and later", async () => {
  test.skip(
    Number(session.serverVersion.split(".")[0]) < 17,
    "The vector type needs SQL Server 2025.",
  );
  await execute(
    databaseName,
    "CREATE TABLE dbo.Embeddings (Id int NOT NULL PRIMARY KEY, Embedding vector(3) NULL);",
  );
  const embeddings = await structure("Embeddings");
  expect(embeddings.columns.map((column) => column.type)).toEqual([
    "int",
    "vector(3)",
  ]);
});
test("sql_variant decimals keep every digit in query results", async () => {
  const response = await query(
    "SELECT CAST(CAST(12345678901234567890123456789012345678 AS decimal(38,0)) AS sql_variant) AS Value, CAST(CAST(-1.5 AS decimal(5,2)) AS sql_variant) AS Small;",
  );
  expect(response.error).toBeNull();
  expect(response.results[0].page.rows).toEqual([
    ["12345678901234567890123456789012345678", "-1.50"],
  ]);
});
test("CLR values read as their bytes in pages, query results and exports, and other columns stay editable", async () => {
  await execute(
    databaseName,
    `CREATE TABLE dbo.Places (
       Id int NOT NULL PRIMARY KEY, Node hierarchyid NULL, Place geography NULL, Label nvarchar(50) NULL);
     INSERT dbo.Places VALUES
       (1, hierarchyid::Parse('/1/'), geography::Point(55.6761, 12.5683, 4326), N'Copenhagen'),
       (2, NULL, NULL, N'Nowhere');`,
  );
  // An independent client serializes the same values, as SSMS shows them.
  const expected = (
    await rows<Record<string, string | null>>(
      databaseName,
      `SELECT CONVERT(nvarchar(10), Id) AS Id,
         CONVERT(varchar(max), CONVERT(varbinary(max), Node), 1) AS Node,
         CONVERT(varchar(max), CONVERT(varbinary(max), Place), 1) AS Place, Label
       FROM dbo.Places ORDER BY Id`,
    )
  ).map((row) => [row.Id, row.Node ?? null, row.Place ?? null, row.Label]);
  expect(expected[0][1]).toMatch(/^0x[0-9A-F]+$/);
  expect(expected[1]).toEqual(["2", null, null, "Nowhere"]);

  const request = tableRequest("Places");
  const data = await page(request);
  expect(data.rows).toEqual(expected);
  expect(
    data.columns.map(({ name, type, editable }) => [name, type, editable]),
  ).toEqual([
    ["Id", "int", true],
    ["Node", "hierarchyid", false],
    ["Place", "geography", false],
    ["Label", "nvarchar", true],
  ]);

  const result = await query("SELECT * FROM dbo.Places ORDER BY Id;");
  expect(result.error).toBeNull();
  expect(result.results[0].page.rows).toEqual(expected);
  expect(result.results[0].columns[1].type).toMatch(/hierarchyid$/);
  for (const body of [
    { table: request, format: "json" },
    { resultId: result.results[0].id, format: "json" },
  ]) {
    const exported = await api.post(url("/export"), { data: body });
    expect(exported.ok(), await exported.text()).toBe(true);
    expect(await exported.json()).toEqual(
      expected.map(([Id, Node, Place, Label]) => ({
        Id: Number(Id),
        Node,
        Place,
        Label,
      })),
    );
  }
  const csv = await api.post(url("/export"), {
    data: { table: request, format: "csv" },
  });
  expect(normalizeCsv(await csv.text())).toBe(
    csvForRows(
      expected.map(([Id, Node, Place, Label]) => ({ Id, Node, Place, Label })),
    ),
  );

  // What docs/usage.md promises for these columns, and what it says still fails.
  const ids = async (body: TableRequest) => {
    const response = await api.post(url("/table"), { data: body });
    return response.ok()
      ? ((await response.json()) as GridResult).rows.map((row) => row[0])
      : response.status();
  };
  expect(
    await ids({
      ...request,
      filters: [{ column: "Node", operator: "is null", value: "" }],
    }),
  ).toEqual(["2"]);
  expect(
    await ids({
      ...request,
      filters: [{ column: "Place", operator: "is not null", value: "" }],
    }),
  ).toEqual(["1"]);
  expect(await ids({ ...request, sort: "Node" })).toEqual(["2", "1"]);
  for (const column of ["Node", "Place"])
    expect(
      await ids({
        ...request,
        filters: [{ column, operator: "=", value: expected[0][1]! }],
      }),
    ).toBe(400);
  expect(await ids({ ...request, sort: "Place" })).toBe(400);

  const original = Object.fromEntries(
    data.columns.map((column, i) => [column.name, data.rows[0][i]]),
  );
  const edit = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "Places",
      rows: [{ original, changes: [{ column: "Label", value: "København" }] }],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  expect(
    await rows(databaseName, "SELECT Label FROM dbo.Places WHERE Id=1"),
  ).toEqual([{ Label: "København" }]);
  const readOnly = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "Places",
      rows: [
        {
          original: { ...original, Label: "København" },
          changes: [{ column: "Node", value: "0x58" }],
        },
      ],
    },
  });
  expect(readOnly.status()).toBe(400);
  expect(await readOnly.json()).toEqual({ error: "This column is read-only." });
});
test("vector values read as their numbers and leave other columns editable on SQL Server 2025 and later", async () => {
  test.skip(
    Number(session.serverVersion.split(".")[0]) < 17,
    "The vector type needs SQL Server 2025.",
  );
  await execute(
    databaseName,
    `CREATE TABLE dbo.Vectors (Id int NOT NULL PRIMARY KEY, Embedding vector(3) NULL, Label nvarchar(50) NULL);
     INSERT dbo.Vectors VALUES (1, '[1, 2.5, -3]', N'first'), (2, NULL, N'second');`,
  );
  const request = tableRequest("Vectors");
  const data = await page(request);
  expect(
    data.columns.map(({ name, type, editable }) => [name, type, editable]),
  ).toEqual([
    ["Id", "int", true],
    ["Embedding", "vector", false],
    ["Label", "nvarchar", true],
  ]);
  // The exact number format is the driver's; the values must be the stored ones.
  const embeddings = (grid: GridResult, column = 1) =>
    grid.rows.map((row) => row[column] && JSON.parse(row[column]));
  expect(embeddings(data)).toEqual([[1, 2.5, -3], null]);
  const status = async (body: TableRequest) =>
    (await api.post(url("/table"), { data: body })).status();
  const nulls = await page({
    ...request,
    filters: [{ column: "Embedding", operator: "is null", value: "" }],
  });
  expect(nulls.rows.map((row) => row[0])).toEqual(["2"]);
  expect(await status({ ...request, sort: "Embedding" })).toBe(400);
  expect(
    await status({
      ...request,
      filters: [{ column: "Embedding", operator: "=", value: "[1,2.5,-3]" }],
    }),
  ).toBe(400);
  const result = await query("SELECT Embedding FROM dbo.Vectors ORDER BY Id;");
  expect(result.error).toBeNull();
  expect(embeddings(result.results[0].page, 0)).toEqual([[1, 2.5, -3], null]);

  const original = Object.fromEntries(
    data.columns.map((column, i) => [column.name, data.rows[0][i]]),
  );
  const edit = await api.post(url("/edit"), {
    data: {
      schema: "dbo",
      table: "Vectors",
      rows: [{ original, changes: [{ column: "Label", value: "edited" }] }],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  const [saved] = await rows<{ Label: string; Embedding: string }>(
    databaseName,
    "SELECT Label, CAST(Embedding AS nvarchar(max)) AS Embedding FROM dbo.Vectors WHERE Id=1",
  );
  expect(saved.Label).toBe("edited");
  expect(JSON.parse(saved.Embedding)).toEqual([1, 2.5, -3]);
});
test("tables keyed by a type a save cannot compare exactly are read-only", async () => {
  await execute(
    databaseName,
    `CREATE TABLE dbo.Tree (Node hierarchyid NOT NULL PRIMARY KEY, Label nvarchar(50) NULL);
     INSERT dbo.Tree VALUES (hierarchyid::Parse('/'), N'root');
     CREATE TABLE dbo.VariantKeys (Id sql_variant NOT NULL PRIMARY KEY, Label nvarchar(50) NULL);
     INSERT dbo.VariantKeys VALUES (CAST(1 AS int), N'one');`,
  );
  for (const [name, label] of [
    ["Tree", "root"],
    ["VariantKeys", "one"],
  ]) {
    const data = await page(tableRequest(name));
    expect(data.columns.map((column) => column.editable)).toEqual([
      false,
      false,
    ]);
    const response = await api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: name,
        rows: [
          {
            original: Object.fromEntries(
              data.columns.map((column, i) => [column.name, data.rows[0][i]]),
            ),
            changes: [{ column: "Label", value: "edited" }],
          },
        ],
      },
    });
    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({
      error: "This column is read-only.",
    });
    expect(await rows(databaseName, `SELECT Label FROM dbo.${name}`)).toEqual([
      { Label: label },
    ]);
  }
});
test("a trigger's result set does not stand in for the count of saved rows", async () => {
  await execute(
    databaseName,
    "CREATE TABLE dbo.Audited (Id int NOT NULL PRIMARY KEY, Label nvarchar(50) NULL); INSERT dbo.Audited VALUES (1, N'first');",
  );
  // Fires for stale updates too, and its own statements count two rows. CREATE TRIGGER must
  // start its batch, and the observer prefixes SET NOCOUNT ON under Windows authentication.
  const trigger = await query(
    "CREATE TRIGGER dbo.AuditedChanged ON dbo.Audited AFTER UPDATE AS SELECT 1 AS Audit UNION ALL SELECT 2;",
  );
  expect(trigger.error).toBeNull();
  const save = (value: string) =>
    api.post(url("/edit"), {
      data: {
        schema: "dbo",
        table: "Audited",
        rows: [
          {
            original: { Id: "1", Label: "first" },
            changes: [{ column: "Label", value }],
          },
        ],
      },
    });
  const saved = await save("second");
  expect(saved.status(), await saved.text()).toBe(200);
  const stale = await save("stale");
  expect(stale.status(), await stale.text()).toBe(409);
  expect(await rows(databaseName, "SELECT Label FROM dbo.Audited")).toEqual([
    { Label: "second" },
  ]);
});
