// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Workspace } from "../../src/Workspace";
import { download } from "../../src/api";
import type {
  GridResult,
  Library,
  QueryResponse,
  Session,
} from "../../src/types";

vi.mock("../../src/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/api")>()),
  download: vi.fn(),
}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const session: Session = {
  id: "presentation",
  name: "Presentation",
  database: "Synthetic",
  server: "test",
  serverVersion: "test",
  profileId: null,
  color: null,
  catalog: [{ schema: "dbo", name: "Example", kind: "table" }],
};
const library: Library = {
  folders: [
    { id: "parent", name: "Parent" },
    { id: "child", name: "Child", parentId: "parent" },
  ],
  queries: [
    {
      id: "saved",
      name: "Saved query",
      folderId: "child",
      sql: "SELECT saved;",
    },
  ],
};
const page = (value: string): GridResult => ({
  columns: [
    {
      name: "Value",
      type: "nvarchar",
      nullable: true,
      editable: false,
      primaryKey: false,
      generated: false,
    },
  ],
  rows: [[value]],
  total: 1,
  hasMore: false,
});
function response(value: unknown) {
  return new Response(JSON.stringify(value));
}
async function render(sql = "SELECT draft;", onLibrary = vi.fn()) {
  function Parent() {
    const [text, setText] = useState(sql);
    const [queries, setQueries] = useState(library);
    return createElement(Workspace, {
      id: "presentation",
      active: true,
      closing: false,
      session,
      onSession: () => {},
      sql: text,
      setSql: setText,
      library: queries,
      scriptFolders: {
        folders: [],
        listings: {},
        adding: false,
        refresh: async () => {},
        addFromPicker: async () => {},
        remove: async () => {},
        sort: "name",
        setSort: () => {},
      },
      setLibrary: (change) => {
        onLibrary(change);
        setQueries(change);
      },
      savedConnection: null,
      reconnecting: false,
      reconnectError: "",
      onConnect: () => {},
      onChooseConnection: () => {},
      onActivity: () => {},
      onPaneResize: () => {},
      defaultTimeoutSeconds: 120,
    });
  }
  await import("../../src/SqlEditor");
  await act(async () => root.render(createElement(Parent)));
}
function button(text: string, scope: ParentNode = host) {
  const match = [...scope.querySelectorAll("button")].find((button) =>
    button.textContent?.trim().startsWith(text),
  );
  if (!match) throw new Error(`Button not found: ${text}`);
  return match;
}
async function click(text: string, scope: ParentNode = host) {
  await act(async () => button(text, scope).click());
}
async function select(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function submit() {
  await act(async () =>
    host
      .querySelector("dialog form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

it("keeps results hidden until execution and shows statement counts and messages without a grid", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        results: [],
        recordsAffected: 3,
        messages: ["Statement complete"],
      }),
    ),
  );
  await render();
  expect(host.querySelector(".results-pane")).toBeNull();
  await click("Run SQL");
  expect(host.querySelector(".results-heading")!.textContent).toContain(
    "3 rows affected",
  );
  expect(host.querySelector(".query-messages pre")!.textContent).toBe(
    "Statement complete",
  );
  expect(host.querySelector(".grid-scroll")).toBeNull();
  expect(host.querySelector(".results-heading")!.textContent).not.toContain(
    "Copy all as text",
  );
  expect(host.querySelector(".results-heading")!.textContent).not.toContain(
    "Export result",
  );
});

it("keeps partial results and messages visible and exports the selected result with a fresh dialog", async () => {
  const result: QueryResponse = {
    results: ["first", "second"].map((id) => ({
      id,
      rowCount: 1,
      columns: page(id).columns,
      page: page(id),
    })),
    recordsAffected: -1,
    messages: ["Before failure", "After first result"],
    error: "A later statement failed",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response(result)),
  );
  await render();
  await click("Run SQL");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain(
    result.error,
  );
  expect(host.querySelector(".query-messages pre")!.textContent).toBe(
    result.messages.join("\n"),
  );
  expect(host.querySelector('[data-cell="0:0"]')!.textContent).toBe("first");
  await click("Result 2");
  expect(host.querySelector('[data-cell="0:0"]')!.textContent).toBe("second");
  await click("Export result");
  expect(host.querySelector("dialog h2")!.textContent).toBe(
    "Export query result",
  );
  expect(host.querySelectorAll("dialog select")).toHaveLength(1);
  await select(host.querySelector("dialog select")!, "json");
  await submit();
  expect(download).toHaveBeenLastCalledWith(
    "/sessions/presentation/export",
    { resultId: "second", format: "json" },
    "query-result.json",
    expect.any(AbortSignal),
  );
  expect(host.querySelector("dialog")).toBeNull();
  await click("Export result");
  expect(host.querySelector<HTMLSelectElement>("dialog select")!.value).toBe(
    "csv",
  );
  await click("Cancel", host.querySelector("dialog")!);
  expect(download).toHaveBeenCalledTimes(1);
});

it("disables result actions while a new query runs and cancels through the workspace controller", async () => {
  let running = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      if (!running)
        return response({
          results: [
            {
              id: "first",
              rowCount: 1,
              columns: page("first").columns,
              page: page("first"),
            },
          ],
          recordsAffected: -1,
          messages: [],
        });
      return new Promise<Response>((_resolve, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(new Error("Aborted")),
        ),
      );
    }),
  );
  await render();
  await click("Run SQL");
  running = true;
  await click("Run SQL");
  for (const action of host.querySelectorAll<HTMLButtonElement>(
    ".results-heading button",
  ))
    expect(action.disabled).toBe(true);
  await click("Cancel");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain(
    "Operation cancelled.",
  );
  expect(button("Export result").disabled).toBe(false);
  expect(host.querySelector('[data-cell="0:0"]')!.textContent).toBe("first");
});

it("saves an existing query in its nested folder and discards cancelled dialog edits", async () => {
  const onLibrary = vi.fn();
  await render("", onLibrary);
  await click("SQL scripts");
  await click("Saved query");
  await click("Save query");
  expect(host.querySelector<HTMLInputElement>("dialog input")!.value).toBe(
    "Saved query",
  );
  expect(host.querySelector<HTMLSelectElement>("dialog select")!.value).toBe(
    "child",
  );
  expect(host.querySelector('dialog option[value="child"]')!.textContent).toBe(
    "Parent / Child",
  );
  await select(host.querySelector("dialog select")!, "");
  await click("Cancel", host.querySelector("dialog")!);
  expect(onLibrary).not.toHaveBeenCalled();
  await click("Save query");
  expect(host.querySelector<HTMLSelectElement>("dialog select")!.value).toBe(
    "child",
  );
  await submit();
  expect(onLibrary).toHaveBeenCalledExactlyOnceWith(library);
  expect(host.querySelector("dialog")).toBeNull();
  expect(host.querySelector(".banner.notice")!.textContent).toContain(
    "Query saved on this PC.",
  );
});

it("exports a table with the chosen format and applied filters, or all rows by default", async () => {
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
    response(page("row")),
  );
  vi.stubGlobal("fetch", fetch);
  await render("");
  await click("Example");
  await act(async () =>
    host
      .querySelector<HTMLElement>('[data-cell="0:0"]')!
      .dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      ),
  );
  await click("Add filter for this value", document);
  await click("Apply filters");
  const request = JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string);
  expect(request.filters).toEqual([
    { column: "Value", operator: "=", value: "row" },
  ]);
  await click("Export");
  expect(host.querySelector("dialog h2")!.textContent).toBe("Export table");
  await submit();
  expect(download).toHaveBeenLastCalledWith(
    "/sessions/presentation/export",
    { table: { ...request, filters: [] }, format: "csv" },
    "Example.csv",
    expect.any(AbortSignal),
  );
  await click("Export");
  const selects = host.querySelectorAll<HTMLSelectElement>("dialog select");
  await select(selects[0], "json");
  await select(selects[1], "filtered");
  await submit();
  expect(download).toHaveBeenLastCalledWith(
    "/sessions/presentation/export",
    { table: request, format: "json" },
    "Example.json",
    expect.any(AbortSignal),
  );
});

it("forgets an editor's selection when the editor goes away, so Run executes the visible script", async () => {
  const fetch = vi.fn(async (path: string, _init?: RequestInit) =>
    response(
      path.endsWith("/table")
        ? page("row")
        : { results: [], recordsAffected: 0, messages: [] },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await render("SELECT 1;\nSELECT 2;");
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor")!)!;
  await act(async () => view.dispatch({ selection: { anchor: 0, head: 9 } }));
  expect(button("Run selection")).toBeTruthy();
  await click("Example");
  await click("SQL query", host.querySelector(".tab-bar")!);
  await click("Run SQL");
  expect(JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string).sql).toBe(
    "SELECT 1;\nSELECT 2;",
  );
});

it("keeps showing the applied filter when the unfiltered reload after removing it fails", async () => {
  let fail = false;
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
    fail
      ? new Response(JSON.stringify({ error: "Reload failed" }), {
          status: 500,
        })
      : response(page("row")),
  );
  vi.stubGlobal("fetch", fetch);
  await render("");
  await click("Example");
  await act(async () =>
    host
      .querySelector<HTMLElement>('[data-cell="0:0"]')!
      .dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      ),
  );
  await click("Add filter for this value", document);
  await click("Apply filters");
  fail = true;
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="Remove filter 1"]')!
      .click(),
  );
  expect(
    JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string).filters,
  ).toEqual([]);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain(
    "Reload failed",
  );
  expect(
    host.querySelector<HTMLInputElement>('[aria-label="Filter 1 value"]')!
      .value,
  ).toBe("row");
  expect(button("Apply filters")).toBeTruthy();
});

it("shows table and matching row counts for the applied filters, not unapplied ones", async () => {
  const tableRows = 245;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/structure"))
      return response({
        columns: [
          {
            ...page("").columns[0],
            identity: null,
            default: null,
            computed: null,
            collation: null,
            properties: [],
          },
        ],
        properties: [],
      });
    const { filters, offset } = JSON.parse(init!.body as string);
    const matching = filters.length ? 1 : tableRows;
    const loaded = Math.min(200, matching - offset);
    return response({
      ...page(""),
      rows: Array.from({ length: loaded }, (_, i) => [String(offset + i)]),
      hasMore: offset + loaded < matching,
      total: matching,
      tableTotal: tableRows,
    });
  });
  vi.stubGlobal("fetch", fetch);
  const summary = () =>
    host.querySelector(".status-bar > div:first-child")!.textContent;
  const range = () =>
    host.querySelector(".status-bar > div:last-child > span")!.textContent;
  await render("");
  await click("Example");
  expect(summary()).toContain("200 rows loaded · 245 total");
  expect(range()).toBe("1–200 of 245");
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click(),
  );
  expect(summary()).toContain("45 rows loaded · 245 total");
  expect(range()).toBe("201–245 of 245");
  await click("Add filter");
  expect(summary()).toContain("45 rows loaded · 245 total");
  expect(summary()).not.toContain("matching");
  await click("Apply filters");
  expect(summary()).toContain("1 row loaded · 1 matching of 245 total");
  expect(range()).toBe("1–1 of 1");
  const views = host.querySelector(".view-switch")!;
  await click("Structure", views);
  expect(summary()).toContain("1 column");
  expect(summary()).not.toContain("loaded");
  await click("Data", views);
  expect(summary()).toContain("1 row loaded · 1 matching of 245 total");
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="Remove filter 1"]')!
      .click(),
  );
  expect(summary()).toContain("200 rows loaded · 245 total");
  expect(summary()).not.toContain("matching");
  expect(range()).toBe("1–200 of 245");
});

it("keeps the loaded page and pagination when counting rows times out", async () => {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/structure"))
      return response({
        columns: [
          {
            ...page("").columns[0],
            identity: null,
            default: null,
            computed: null,
            collation: null,
            properties: [],
          },
        ],
        properties: [],
      });
    const { filters } = JSON.parse(init!.body as string);
    // A filtered first page that holds every match knows its count; only the table's count timed out.
    return filters.length
      ? response({
          ...page(""),
          rows: [["0"]],
          hasMore: false,
          total: 1,
          tableTotal: null,
          countTimedOut: true,
        })
      : response({
          ...page(""),
          rows: Array.from({ length: 200 }, (_, i) => [String(i)]),
          hasMore: true,
          total: null,
          tableTotal: null,
          countTimedOut: true,
        });
  });
  vi.stubGlobal("fetch", fetch);
  const summary = () =>
    host.querySelector(".status-bar > div:first-child")!.textContent;
  const range = () =>
    host.querySelector(".status-bar > div:last-child > span")!.textContent;
  const next = () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
  await render("");
  await click("Example");
  expect(summary()).toContain("200 rows loaded · count timed out");
  expect(range()).toBe("1–200");
  expect(next().disabled).toBe(false);
  await click("Add filter");
  await click("Apply filters");
  expect(summary()).toContain(
    "1 row loaded · 1 matching · table count timed out",
  );
  expect(summary()).not.toContain("total");
  expect(range()).toBe("1–1 of 1");
  expect(next().disabled).toBe(true);
});
