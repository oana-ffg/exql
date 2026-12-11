import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import sql from "mssql";
import type { Connection } from "../../src/types.ts";

const run = promisify(execFile);
// One name per worker process. A test that times out during teardown can leave its
// database behind, and the replacement worker must not collide with it.
export const databaseName = `ExqlTest_${randomUUID().replaceAll("-", "")}`;
export const settings = {
  server: process.env.EXQL_TEST_SERVER ?? "localhost",
  authentication: process.env.EXQL_TEST_AUTH ?? "windows",
  username: process.env.EXQL_TEST_USER ?? "",
  password: process.env.EXQL_TEST_PASSWORD ?? "",
};
if (!["windows", "sql"].includes(settings.authentication))
  throw new Error("EXQL_TEST_AUTH must be windows or sql.");

export function connectionFor(database: string): Connection {
  return {
    ...settings,
    database,
    authentication: settings.authentication as "windows" | "sql",
    encrypt: true,
    trustServerCertificate: true,
  };
}
export const connection = connectionFor(databaseName);

export function connectionString(
  database = databaseName,
  login = settings.authentication === "sql"
    ? { username: settings.username, password: settings.password }
    : null,
) {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  return `Server=${quote(settings.server)};Database=${quote(database)};${
    login
      ? `User ID=${quote(login.username)};Password=${quote(login.password)};`
      : "Integrated Security=True;"
  }Encrypt=True;TrustServerCertificate=True;Connect Timeout=25;`;
}

// Independent of ExQL: the Windows framework SQL client uses the current identity;
// tedious connects directly on either OS for the SQL-authenticated CI matrix.
export async function execute(
  database: string,
  command: string,
): Promise<string> {
  if (settings.authentication === "windows") {
    // Sent on stdin, so a disposable login's password never reaches the disk.
    const pending = run(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        fileURLToPath(new URL("./sql.ps1", import.meta.url)),
        "-Server",
        settings.server,
        "-Database",
        database,
      ],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
    );
    let writeError: Error | undefined;
    pending.child.stdin!.once("error", (error) => (writeError = error));
    pending.child.stdin!.end(`SET NOCOUNT ON;\n${command}`, "utf8");
    // An observer that exits early reports its own SQL error here, and the
    // broken pipe is only a consequence of it.
    const { stdout } = await pending;
    if (writeError) throw writeError;
    return stdout;
  }
  const [server, port] = settings.server.replace(/^tcp:/, "").split(",");
  const pool = await new sql.ConnectionPool({
    server,
    port: Number(port ?? 1433),
    database,
    user: settings.username,
    password: settings.password,
    options: { encrypt: true, trustServerCertificate: true },
    connectionTimeout: 10_000,
    requestTimeout: 60_000,
  }).connect();
  try {
    const result = await pool.request().batch(command);
    return (result.recordset ?? [])
      .map((row) => Object.values(row)[0])
      .join("");
  } finally {
    await pool.close();
  }
}

export async function rows<T = Record<string, unknown>>(
  database: string,
  select: string,
): Promise<T[]> {
  const json = await execute(
    database,
    `SELECT COALESCE(NULLIF((${select} FOR JSON PATH, INCLUDE_NULL_VALUES), N''), N'[]') AS Json;`,
  );
  return JSON.parse(json.trim().split(/\r?\n/).join(""));
}

export async function tableRows(
  database: string,
  table: string,
  suffix = "ORDER BY [Id]",
) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(table))
    throw new Error("Invalid fixture table.");
  const columns = await rows<{ name: string; type: string }>(
    database,
    `SELECT c.name, t.name AS type FROM sys.columns c JOIN sys.types t ON c.user_type_id=t.user_type_id WHERE c.object_id=OBJECT_ID(N'dbo.${table}') ORDER BY c.column_id`,
  );
  const expressions = columns.map(({ name, type }) => {
    const identifier = `[${name.replaceAll("]", "]]")}]`;
    let expression = `CONVERT(nvarchar(max), ${identifier})`;
    if (["binary", "varbinary", "timestamp", "rowversion"].includes(type))
      expression = `CONVERT(varchar(max), CONVERT(varbinary(max), ${identifier}), 1)`;
    if (
      [
        "date",
        "datetime",
        "smalldatetime",
        "datetime2",
        "datetimeoffset",
      ].includes(type)
    )
      expression = `CONVERT(nvarchar(50), ${identifier}, 126)`;
    if (["datetime", "smalldatetime"].includes(type))
      expression = `REPLACE(CONVERT(nvarchar(23), CONVERT(datetime, ${identifier}), 121), N' ', N'T')`;
    if (type === "uniqueidentifier")
      expression = `LOWER(CONVERT(nvarchar(36), ${identifier}))`;
    if (type === "money")
      expression = `CONVERT(nvarchar(30), CONVERT(decimal(19,4), ${identifier}))`;
    if (type === "bit")
      expression = `CASE WHEN ${identifier} IS NULL THEN NULL WHEN ${identifier}=1 THEN N'true' ELSE N'false' END`;
    return `${expression} AS ${identifier}`;
  });
  return rows<Record<string, string | null>>(
    database,
    `SELECT ${expressions.join(",")} FROM dbo.[${table}] AS source ${suffix.replace(/ORDER BY \[?Id\]?/i, "ORDER BY source.[Id]")}`,
  );
}

export class DisposableDatabase {
  private created = false;
  readonly name: string;
  constructor(name = `ExqlTest_${randomUUID().replaceAll("-", "")}`) {
    this.name = name;
    if (!/^ExqlTest_[a-f0-9]{32}$/.test(name))
      throw new Error(`Refusing non-test database name: ${name}`);
  }
  async create() {
    // CREATE fails if the name already exists. Ownership is recorded only on success.
    await execute("master", `CREATE DATABASE [${this.name}];`);
    this.created = true;
    try {
      const fixture = await readFile(
        new URL("../../scripts/fixture.sql", import.meta.url),
        "utf8",
      );
      for (const batch of fixture.split(/^\s*GO\s*$/gim))
        if (batch.trim()) await execute(this.name, batch);
      return this;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }
  async dispose() {
    if (!this.created) return;
    await execute(
      "master",
      `ALTER DATABASE [${this.name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${this.name}];`,
    );
    this.created = false;
  }
}

/** Whether the server accepts SQL logins, which permission journeys need. */
export async function sqlLoginsAccepted() {
  const [{ integratedOnly }] = await rows<{ integratedOnly: number }>(
    "master",
    "SELECT CONVERT(int, SERVERPROPERTY('IsIntegratedSecurityOnly')) AS integratedOnly",
  );
  return integratedOnly === 0;
}

/** A SQL login that may only read one disposable database. */
export class DisposableLogin {
  readonly username = `ExqlTest_${randomUUID().replaceAll("-", "")}`;
  readonly password = `Exql!${randomUUID()}aB9`;
  private created = false;
  async create(database: DisposableDatabase | string) {
    const name = typeof database === "string" ? database : database.name;
    if (!/^ExqlTest_[a-f0-9]{32}$/.test(name))
      throw new Error(`Refusing to grant access to non-test database: ${name}`);
    await execute(
      "master",
      `CREATE LOGIN [${this.username}] WITH PASSWORD = N'${this.password}', CHECK_POLICY = OFF;`,
    );
    this.created = true;
    try {
      await execute(
        name,
        `CREATE USER [${this.username}] FOR LOGIN [${this.username}]; ALTER ROLE db_datareader ADD MEMBER [${this.username}];`,
      );
      return this;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }
  async dispose() {
    if (!this.created) return;
    // Without pooling, ExQL closes its connections when a request ends. One
    // that does not end in time would make DROP LOGIN fail, so say so instead.
    const sessions = `SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = N'${this.username}'`;
    await expect
      .poll(() => rows("master", sessions), {
        message: `${this.username} still has SQL sessions`,
        timeout: 15_000,
      })
      .toEqual([]);
    await execute("master", `DROP LOGIN [${this.username}];`);
    this.created = false;
  }
}
