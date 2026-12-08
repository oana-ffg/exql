import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Code2,
  Database,
  Download,
  LoaderCircle,
  Play,
  PlugZap,
  RefreshCw,
  Save,
  Square,
  Table2,
  TableProperties,
  X,
} from "lucide-react";
import { request, download, exportText } from "./api";
import { DataGrid } from "./DataGrid";
import { FilterBar } from "./FilterBar";
import { ExportDialog } from "./ExportDialog";
import { QueryResults } from "./QueryResults";
import { SaveQueryDialog } from "./SaveQueryDialog";
import {
  readScript,
  scriptFullPath,
  type OpenScript,
  type ScriptFoldersState,
} from "./scriptFolders";
import { RunTimer } from "./RunTimer";
import { Sidebar } from "./Sidebar";
import { Splitter } from "./Splitter";
import { structureGrid } from "./structure";
import { TimeoutSelect } from "./TimeoutSelect";
import type { Pane } from "./paneLayout";
import { copyText } from "./clipboard";
import {
  formatElapsed,
  formatPageRange,
  formatRowCountSummary,
  resultsText,
} from "./format";
import type {
  Edit,
  Filter,
  ForeignKey,
  GridResult,
  Library,
  QueryResponse,
  SavedQuery,
  Session,
  TableId,
  TableRequest,
  TableStructure,
} from "./types";

const noEdits: Edit[] = [];
const defaultPage = {
  match: "all",
  sort: null,
  descending: false,
  offset: 0,
  limit: 200,
} as const;
interface TableView {
  table: TableId;
  request: TableRequest;
}

const SqlEditor = lazy(() =>
  import("./SqlEditor").then((module) => ({ default: module.SqlEditor })),
);
export function Workspace({
  id,
  active,
  closing,
  session,
  onSession,
  sql,
  setSql,
  library,
  scriptFolders,
  setLibrary,
  savedConnection,
  reconnecting,
  reconnectError,
  onConnect,
  onChooseConnection,
  onActivity,
  onPaneResize,
  defaultTimeoutSeconds,
}: {
  id: string;
  active: boolean;
  closing: boolean;
  session: Session | null;
  onSession: (session: Session | null) => void;
  sql: string;
  setSql: (sql: string) => void;
  library: Library;
  scriptFolders: ScriptFoldersState;
  setLibrary: (change: Library | ((current: Library) => Library)) => void;
  savedConnection: string | null;
  reconnecting: boolean;
  reconnectError: string;
  onConnect: () => void;
  onChooseConnection: () => void;
  onActivity: (id: string, state: { busy: string; edits: number }) => void;
  onPaneResize: (pane: Pane, size: number | null) => void;
  defaultTimeoutSeconds: number;
}) {
  const [mode, setMode] = useState<"table" | "query">(
    sql.trim() ? "query" : "table",
  );
  const [table, setTable] = useState<TableId | null>(null);
  const [tableData, setTableData] = useState<GridResult | null>(null);
  const [tableRequest, setTableRequest] = useState<TableRequest | null>(null);
  // Where to return to after following foreign keys.
  const [tableTrail, setTableTrail] = useState<TableView[]>([]);
  const [tableView, setTableView] = useState<"data" | "structure">("data");
  // Read when first shown, and kept until the table is loaded again.
  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [match, setMatch] = useState<"all" | "any">("all");
  const [edits, setEdits] = useState<Edit[]>([]);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [selection, setSelection] = useState("");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [script, setScript] = useState<OpenScript | null>(null);
  const [loadedSql, setLoadedSql] = useState("");
  const [saveOpen, setSaveOpen] = useState(false);
  const [queryResponse, setQueryResponse] = useState<QueryResponse | null>(
    null,
  );
  const [resultIndex, setResultIndex] = useState(0);
  const [queryData, setQueryData] = useState<GridResult | null>(null);
  const [queryOffset, setQueryOffset] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [generation, setGeneration] = useState(0);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  // Lasts until changed, so re-running a failed migration keeps its longer limit.
  const [timeoutOverride, setTimeoutOverride] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const structureData = useMemo(
    () => structure && structureGrid(structure),
    [structure],
  );
  const showingStructure = mode === "table" && tableView === "structure";
  const data = showingStructure
    ? structureData
    : mode === "table"
      ? tableData
      : queryData;
  const offset = showingStructure
    ? 0
    : mode === "table"
      ? (tableRequest?.offset ?? 0)
      : queryOffset;
  // Counts describe the filters the grid shows, not unapplied edits in the filter bar.
  const tableFiltered = mode === "table" && !!tableRequest?.filters.length;
  const result = queryResponse?.results[resultIndex];
  const scriptFolder = scriptFolders.folders.find(
    (folder) => folder.id === script?.folderId,
  );
  const scriptTitle =
    script && scriptFolder
      ? scriptFullPath(scriptFolder, script.path)
      : undefined;
  const currentScript = useRef({ script, sql, loadedSql });
  useLayoutEffect(() => {
    currentScript.current = { script, sql, loadedSql };
  });
  const savedQuery = library.queries.find((query) => query.id === savedId);

  useLayoutEffect(() => {
    onActivity(id, { busy, edits: edits.length });
  }, [id, edits.length, busy, onActivity]);
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(""), 7000);
    return () => clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    if (!script || busy) return;
    let abort: AbortController | null = null;
    const focus = async () => {
      abort?.abort();
      const next = new AbortController();
      abort = next;
      try {
        const content = await readScript(script, next.signal);
        if (next.signal.aborted) return;
        const current = currentScript.current;
        if (current.script !== script || content.sql === current.loadedSql)
          return;
        if (current.sql === current.loadedSql) {
          setSql(content.sql);
          setLoadedSql(content.sql);
          setSelection("");
          setEditorGeneration((value) => value + 1);
          setNotice("Reloaded " + script.name + " from disk.");
        } else
          setNotice(
            script.name + " changed on disk. Reload from disk to see it.",
          );
      } catch (error) {
        if (!next.signal.aborted) setError((error as Error).message);
      }
    };
    window.addEventListener("focus", focus);
    return () => {
      abort?.abort();
      window.removeEventListener("focus", focus);
    };
  }, [script, busy]);

  const endpoint = useCallback(
    (path: string) => `/sessions/${session!.id}${path}`,
    [session],
  );
  const perform = useCallback(
    async (label: string, task: (signal: AbortSignal) => Promise<void>) => {
      if (controller.current) return;
      const abort = new AbortController();
      controller.current = abort;
      setBusy(label);
      setError("");
      setNotice("");
      const start = performance.now();
      setStartedAt(start);
      try {
        await task(abort.signal);
      } catch (err) {
        if (abort.signal.aborted)
          setError(
            "Operation cancelled. SQL statements that already completed may have committed changes; refresh before retrying.",
          );
        else setError((err as Error).message);
      } finally {
        setElapsed(performance.now() - start);
        setBusy("");
        controller.current = null;
      }
    },
    [],
  );
  const discardEdits = useCallback(() => {
    if (edits.length && !window.confirm("Discard your unsaved cell edits?"))
      return false;
    setEdits([]);
    return true;
  }, [edits]);
  const loadTable = useCallback(
    async (next: TableRequest, nextTable = table!, trail?: TableView[]) => {
      if (!session || !discardEdits()) return;
      await perform("Loading table", async (signal) => {
        const page = await request<GridResult>(
          endpoint("/table"),
          next,
          signal,
        );
        setTable(nextTable);
        setTableRequest(next);
        setTableData(page);
        setTableView("data");
        setStructure(null);
        setFilters(next.filters);
        setMatch(next.match);
        setMode("table");
        if (trail) setTableTrail(trail);
        setGeneration((value) => value + 1);
      });
    },
    [session, discardEdits, perform, table, endpoint],
  );

  const loadStructure = useCallback(async () => {
    if (!session || !table) return;
    await perform("Loading structure", async (signal) => {
      setStructure(
        await request<TableStructure>(
          endpoint("/structure"),
          { schema: table.schema, table: table.name },
          signal,
        ),
      );
      setTableView("structure");
      setGeneration((value) => value + 1);
    });
  }, [session, table, perform, endpoint]);

  const editCell = useCallback(
    (edit: Edit) => {
      if (!data) return;
      const columnIndex = data.columns.findIndex(
        (column) => column.name === edit.column,
      );
      setEdits((current) => [
        ...current.filter(
          (item) => item.row !== edit.row || item.column !== edit.column,
        ),
        ...(data.rows[edit.row][columnIndex] === edit.value ? [] : [edit]),
      ]);
    },
    [data],
  );
  const sortColumn = useCallback(
    (column: string, descending?: boolean) => {
      if (tableRequest)
        void loadTable({
          ...tableRequest,
          sort: column,
          descending:
            descending ??
            (tableRequest.sort === column && !tableRequest.descending),
          offset: 0,
        });
    },
    [tableRequest, loadTable],
  );
  const addFilter = useCallback((filter: Filter) => {
    setFilters((current) => [...current, filter]);
    setNotice("Filter added. Click Apply filters to update the view.");
  }, []);

  const followForeignKey = useCallback(
    (key: ForeignKey, values: string[]) => {
      if (!table || !tableRequest) return;
      void loadTable(
        {
          ...defaultPage,
          schema: key.referencedSchema,
          table: key.referencedTable,
          filters: key.columns.map(({ referencedColumn }, index) => ({
            column: referencedColumn,
            operator: "=",
            value: values[index],
          })),
        },
        {
          schema: key.referencedSchema,
          name: key.referencedTable,
          kind: "table",
        },
        [...tableTrail, { table, request: tableRequest }],
      );
    },
    [table, tableRequest, tableTrail, loadTable],
  );
  async function openTable(next: TableId) {
    await loadTable(
      { ...defaultPage, schema: next.schema, table: next.name, filters: [] },
      next,
      [],
    );
  }
  const previousTable = tableTrail.at(-1);
  function openQuery(query?: SavedQuery, initialSql = "") {
    if (!discardEdits()) return;
    setMode("query");
    setScript(null);
    setLoadedSql("");
    setSelection("");
    setEditorGeneration((value) => value + 1);
    if (query) {
      setSql(query.sql);
      setSavedId(query.id);
    } else {
      setSavedId(null);
      setSql(initialSql);
    }
    setQueryData(null);
    setQueryResponse(null);
    setGeneration((value) => value + 1);
  }
  async function executeQuery(text: string, signal: AbortSignal) {
    const response = await request<QueryResponse>(
      endpoint("/query"),
      { sql: text, timeoutSeconds: timeoutOverride ?? defaultTimeoutSeconds },
      signal,
    );
    setQueryResponse(response);
    setResultIndex(0);
    setQueryData(response.results[0]?.page ?? null);
    setQueryOffset(0);
    setGeneration((value) => value + 1);
    if (response.error) setError(response.error);
    else if (!response.results.length)
      setNotice(
        `Query completed. ${Math.max(0, response.recordsAffected)} rows affected.`,
      );
  }
  async function runQuery() {
    const text = selection || sql;
    if (!session || !text.trim() || busy) return;
    await perform("Running SQL", (signal) => executeQuery(text, signal));
  }
  async function openScript(next: OpenScript, run = false) {
    if (busy || (run && !session) || !discardEdits()) return;
    await perform(run ? "Running SQL" : "Opening script", async (signal) => {
      const content = await readScript(next, signal);
      setMode("query");
      setSavedId(null);
      setScript(next);
      setLoadedSql(content.sql);
      setSql(content.sql);
      setSelection("");
      setEditorGeneration((value) => value + 1);
      setQueryData(null);
      setQueryResponse(null);
      setGeneration((value) => value + 1);
      if (run && content.sql.trim()) await executeQuery(content.sql, signal);
    });
  }
  async function copyAllResults(response: QueryResponse) {
    await perform("Copying results", async (signal) => {
      // Snapshots hold every row; the grid only has the visible page.
      const results = [];
      for (const result of response.results)
        results.push({
          rowCount: result.rowCount,
          csv: await exportText(
            endpoint("/export"),
            { resultId: result.id, format: "csv" },
            signal,
          ),
        });
      await copyText(
        resultsText(
          results,
          response.recordsAffected,
          response.messages,
          response.error,
        ),
        setNotice,
        `Copied ${results.length} ${results.length === 1 ? "result" : "results"} as text.`,
      );
    });
  }
  async function reloadScript() {
    if (!script || busy) return;
    if (
      sql !== loadedSql &&
      !window.confirm(
        "Discard editor changes and reload " + script.name + " from disk?",
      )
    )
      return;
    // The confirmation only covers the text present when it was given.
    const discarded = sql;
    await perform("Reloading script", async (signal) => {
      const content = await readScript(script, signal);
      if (
        currentScript.current.script !== script ||
        currentScript.current.sql !== discarded
      )
        throw new Error(
          `The editor changed while ${script.name} was reloading, so it was kept. Reload from disk again to replace it.`,
        );
      setSql(content.sql);
      setLoadedSql(content.sql);
      setSelection("");
      setEditorGeneration((value) => value + 1);
      setNotice("Reloaded " + script.name + " from disk.");
    });
  }
  async function saveEdits() {
    if (!table || !tableData) return;
    await perform("Saving changes", async (signal) => {
      const rows = [...new Set(edits.map((edit) => edit.row))].map((row) => ({
        original: Object.fromEntries(
          tableData.columns.map((column, i) => [
            column.name,
            tableData.rows[row][i],
          ]),
        ),
        changes: edits
          .filter((edit) => edit.row === row)
          .map(({ column, value }) => ({ column, value })),
      }));
      await request(
        endpoint("/edit"),
        { schema: table.schema, table: table.name, rows },
        signal,
      );
      setEdits([]);
      setNotice(
        `Saved changes to ${rows.length} ${rows.length === 1 ? "row" : "rows"}.`,
      );
      try {
        setTableData(
          await request<GridResult>(endpoint("/table"), tableRequest, signal),
        );
        setGeneration((value) => value + 1);
      } catch (err) {
        setTableData(null);
        throw new Error(
          `Changes were saved, but refreshing failed: ${(err as Error).message}`,
        );
      }
    });
  }
  async function page(nextOffset: number) {
    if (mode === "table" && tableRequest)
      await loadTable({ ...tableRequest, offset: nextOffset });
    else if (result)
      await perform("Loading result", async (signal) => {
        setQueryData(
          await request<GridResult>(
            endpoint(`/results/${result.id}?offset=${nextOffset}`),
            undefined,
            signal,
          ),
        );
        setQueryOffset(nextOffset);
        setGeneration((value) => value + 1);
      });
  }
  function folder(id?: string) {
    const current = library.folders.find((folder) => folder.id === id);
    const name = window
      .prompt(id ? "Rename folder" : "New query folder", current?.name ?? "")
      ?.trim();
    if (!name) return;
    setLibrary({
      ...library,
      folders: id
        ? library.folders.map((folder) =>
            folder.id === id ? { ...folder, name } : folder,
          )
        : [...library.folders, { id: crypto.randomUUID(), name }],
    });
  }
  function deleteFolder(id: string) {
    if (
      library.queries.some((query) => query.folderId === id) ||
      library.folders.some((folder) => folder.parentId === id)
    ) {
      setNotice(
        "Move or delete the queries and subfolders in this folder before deleting it.",
      );
      return;
    }
    setLibrary({
      ...library,
      folders: library.folders.filter((folder) => folder.id !== id),
    });
  }

  const tableGrid = mode === "table" && !showingStructure;
  const grid = data && (
    <DataGrid
      key={`${showingStructure ? "structure" : mode}:${generation}`}
      data={data}
      table={tableGrid ? table : null}
      edits={tableGrid ? edits : noEdits}
      onEdit={editCell}
      sort={tableGrid ? (tableRequest?.sort ?? null) : null}
      descending={tableRequest?.descending ?? false}
      onSort={sortColumn}
      onFilter={addFilter}
      onFollowKey={followForeignKey}
      onNotice={setNotice}
      disabled={!!busy}
      showColumnTypes={!showingStructure}
    />
  );
  const connectionPrompt = (
    <div className={mode === "query" ? "welcome compact" : "welcome"}>
      <p>
        {mode === "query"
          ? "Connect to a database to run your SQL."
          : session
            ? "Choose a table from the explorer, or open a query."
            : "Connect to a database, or open SQL scripts from the sidebar."}
      </p>
      {!session && reconnecting && (
        <p role="status">
          <LoaderCircle size={14} className="spin" /> Reconnecting to{" "}
          {savedConnection}…
        </p>
      )}
      {!session && !reconnecting && (
        <>
          {reconnectError && (
            <p className="form-error" role="alert">
              Could not reconnect to {savedConnection}: {reconnectError}
            </p>
          )}
          <button className="primary" onClick={onConnect}>
            <PlugZap size={16} />
            {savedConnection
              ? `Reconnect to ${savedConnection}`
              : "Connect to database"}
            <ArrowRight size={16} />
          </button>
          {savedConnection && (
            <button onClick={onChooseConnection}>
              Use a different connection
            </button>
          )}
        </>
      )}
    </div>
  );

  return (
    <div
      className="app-shell"
      id={`workspace-${id}`}
      role="tabpanel"
      aria-labelledby={`tab-${id}`}
      hidden={!active}
      // Text typed while its tab is closing would be in neither the saved file nor the tab.
      inert={closing}
    >
      <Sidebar
        visible={active}
        session={session}
        active={mode === "table" ? table : null}
        library={library}
        disabled={!!busy}
        onTable={openTable}
        onRefresh={() =>
          void perform("Refreshing explorer", async (signal) => {
            const catalog = await request<TableId[]>(
              endpoint("/catalog"),
              undefined,
              signal,
            );
            onSession(session ? { ...session, catalog } : null);
          })
        }
        onQuery={openQuery}
        onSql={(text) => openQuery(undefined, text)}
        onNotice={setNotice}
        onNewQuery={() => openQuery()}
        onConnect={onConnect}
        scriptFolders={scriptFolders}
        onScript={openScript}
        onFolder={() => folder()}
        onRenameFolder={folder}
        onDeleteFolder={deleteFolder}
        onDeleteQuery={(id) => {
          if (window.confirm("Delete this saved query?")) {
            setLibrary({
              ...library,
              queries: library.queries.filter((query) => query.id !== id),
            });
            if (savedId === id) setSavedId(null);
          }
        }}
      />
      <Splitter
        pane="sidebarWidth"
        label="Resize sidebar"
        onResize={onPaneResize}
      />
      <main>
        <header className="workspace-header">
          <div className="breadcrumb">
            <Database size={14} />
            <span>{session?.database ?? "Workspace"}</span>
            <span className="slash">/</span>
            <strong title={mode === "query" ? scriptTitle : undefined}>
              {mode === "query"
                ? (script?.name ?? savedQuery?.name ?? "Untitled query")
                : table
                  ? `${table.schema}.${table.name}`
                  : "Overview"}
            </strong>
          </div>
          <div className="connection-status">
            <span className={`connection-dot ${session ? "connected" : ""}`} />
            {session ? "Connected" : reconnecting ? "Reconnecting…" : "Offline"}
            {session && (
              <button
                className="icon-button"
                title="Disconnect"
                aria-label="Disconnect"
                disabled={!!busy}
                onClick={async () => {
                  if (discardEdits())
                    await perform("Disconnecting", async () => {
                      await request(
                        endpoint(""),
                        undefined,
                        undefined,
                        "DELETE",
                      );
                      onSession(null);
                      setTableTrail([]);
                      setTable(null);
                      setTableData(null);
                      setTableView("data");
                      setStructure(null);
                      setQueryData(null);
                      setQueryResponse(null);
                    });
                }}
              >
                <PlugZap size={14} />
              </button>
            )}
          </div>
        </header>
        {(table || mode === "query") && (
          <div className="tab-bar">
            <button
              className={mode === "table" ? "tab active" : "tab"}
              disabled={!table || !!busy}
              onClick={() => {
                if (discardEdits()) setMode("table");
              }}
            >
              <Table2 size={14} />
              {table?.name ?? "Table"}
            </button>
            <button
              title={scriptTitle}
              className={mode === "query" ? "tab active" : "tab"}
              disabled={!!busy}
              onClick={() => {
                if (discardEdits()) setMode("query");
              }}
            >
              <Code2 size={14} />
              {script?.name ?? savedQuery?.name ?? "SQL query"}
            </button>
          </div>
        )}
        {error && (
          <div className="banner error" role="alert">
            <span>{error}</span>
            <button
              className="icon-button"
              aria-label="Dismiss error"
              onClick={() => setError("")}
            >
              <X size={15} />
            </button>
          </div>
        )}
        {notice && (
          <div className="banner notice" role="status">
            <Check size={15} />
            <span>{notice}</span>
            <button
              className="icon-button"
              aria-label="Dismiss notice"
              onClick={() => setNotice("")}
            >
              <X size={15} />
            </button>
          </div>
        )}
        {mode === "query" ? (
          <>
            <div className="query-toolbar">
              <div>
                <Code2 size={15} />
                <strong title={scriptTitle}>
                  {script?.name ?? savedQuery?.name ?? "Untitled query"}
                </strong>
                <span className="hint">T-SQL</span>
              </div>
              <div>
                {script && (
                  <button disabled={!!busy} onClick={() => void reloadScript()}>
                    <RefreshCw size={14} />
                    Reload from disk
                  </button>
                )}
                <button
                  onClick={() => setSaveOpen(true)}
                  disabled={!sql.trim()}
                >
                  <Save size={14} />
                  Save query
                </button>
                <label className="timeout-picker">
                  Timeout
                  <TimeoutSelect
                    label="Timeout for this script"
                    value={timeoutOverride}
                    defaultSeconds={defaultTimeoutSeconds}
                    onChange={setTimeoutOverride}
                    disabled={!!busy}
                  />
                </label>
                <button
                  className="primary"
                  disabled={!session || !!busy || !(selection || sql).trim()}
                  onClick={runQuery}
                >
                  <Play size={14} />
                  {selection ? "Run selection" : "Run SQL"}
                  <kbd>Ctrl ↵</kbd>
                </button>
              </div>
            </div>
            <div className="query-panes">
              <div className={data ? "editor-pane split" : "editor-pane"}>
                <Suspense
                  fallback={
                    <div className="sql-editor hint">Loading editor…</div>
                  }
                >
                  <SqlEditor
                    key={editorGeneration}
                    value={sql}
                    onChange={setSql}
                    onSelection={setSelection}
                    onRun={runQuery}
                    canRun={!!session && !busy && !!(selection || sql).trim()}
                    onNotice={setNotice}
                  />
                </Suspense>
              </div>
              {data && (
                <Splitter
                  pane="editorHeight"
                  label="Resize SQL editor and results"
                  onResize={onPaneResize}
                />
              )}
              {queryResponse && (
                <QueryResults
                  response={queryResponse}
                  resultIndex={resultIndex}
                  hasData={!!data}
                  busy={!!busy}
                  onSelectResult={(index) => {
                    setResultIndex(index);
                    setQueryData(queryResponse.results[index].page);
                    setQueryOffset(0);
                    setGeneration((value) => value + 1);
                  }}
                  onCopyAll={() => void copyAllResults(queryResponse)}
                  onExport={() => setExportOpen(true)}
                >
                  {grid}
                </QueryResults>
              )}
            </div>
            {!session && connectionPrompt}
          </>
        ) : (
          <>
            {table && (
              <>
                <div className="table-toolbar">
                  <div>
                    <h1>{table.name}</h1>
                    <span className="tag">{table.kind}</span>
                    <div
                      className="view-switch"
                      role="group"
                      aria-label="Table view"
                    >
                      <button
                        aria-pressed={!showingStructure}
                        disabled={!!busy}
                        onClick={() => setTableView("data")}
                      >
                        <Table2 size={14} />
                        Data
                      </button>
                      <button
                        aria-pressed={showingStructure}
                        disabled={!!busy}
                        onClick={() => {
                          if (structure) setTableView("structure");
                          else void loadStructure();
                        }}
                      >
                        <TableProperties size={14} />
                        Structure
                      </button>
                    </div>
                  </div>
                  <div>
                    {previousTable && (
                      <button
                        disabled={!!busy}
                        onClick={() =>
                          void loadTable(
                            previousTable.request,
                            previousTable.table,
                            tableTrail.slice(0, -1),
                          )
                        }
                      >
                        <ArrowLeft size={14} />
                        Back to {previousTable.table.name}
                      </button>
                    )}
                    <button
                      disabled={!!busy}
                      onClick={() =>
                        showingStructure
                          ? void loadStructure()
                          : tableRequest && loadTable(tableRequest)
                      }
                    >
                      <RefreshCw size={14} />
                      Refresh
                    </button>
                    {!showingStructure && (
                      <button
                        disabled={!!busy || !data}
                        onClick={() => setExportOpen(true)}
                      >
                        <Download size={14} />
                        Export
                      </button>
                    )}
                  </div>
                </div>
                {showingStructure ? (
                  structure && (
                    <ObjectProperties
                      kind={table.kind}
                      properties={structure.properties}
                    />
                  )
                ) : (
                  <FilterBar
                    columns={tableData?.columns ?? []}
                    filters={filters}
                    match={match}
                    onMatch={setMatch}
                    onChange={(next) => {
                      if (next.length || !tableRequest?.filters.length) {
                        setFilters(next);
                        return;
                      }
                      // The grid stays filtered unless the reload happens, and it can be declined
                      // or fail, so until it succeeds the bar shows what is applied.
                      setFilters(tableRequest.filters);
                      setMatch(tableRequest.match);
                      void loadTable({
                        ...tableRequest,
                        filters: [],
                        offset: 0,
                      });
                    }}
                    onApply={() =>
                      tableRequest &&
                      loadTable({ ...tableRequest, filters, match, offset: 0 })
                    }
                    disabled={!!busy}
                  />
                )}
              </>
            )}
            {grid ?? connectionPrompt}
          </>
        )}
        {edits.length > 0 && mode === "table" && (
          <div className="edit-bar">
            <span>
              <span className="amber-dot" />
              {edits.length} unsaved {edits.length === 1 ? "cell" : "cells"}
            </span>
            <button disabled={!!busy} onClick={() => discardEdits()}>
              Discard changes
            </button>
            <button className="primary" disabled={!!busy} onClick={saveEdits}>
              <Check size={14} />
              Save changes
            </button>
          </div>
        )}
        <footer className="status-bar">
          <div>
            {busy ? (
              <>
                <LoaderCircle size={13} className="spin" />
                {busy}…
                <RunTimer startedAt={startedAt} />
                <button
                  className="cancel-button"
                  onClick={() => controller.current?.abort()}
                  disabled={!controller.current}
                >
                  <Square size={10} />
                  Cancel
                </button>
              </>
            ) : (
              <>
                <span
                  className={`connection-dot ${session ? "connected" : ""}`}
                />
                {showingStructure && data
                  ? `${data.rows.length.toLocaleString()} ${data.rows.length === 1 ? "column" : "columns"}`
                  : data
                    ? formatRowCountSummary(
                        data.rows.length,
                        data.total,
                        data.tableTotal,
                        tableFiltered,
                        data.countTimedOut,
                      )
                    : "Ready"}
                {elapsed !== null && (
                  <span className="muted">· {formatElapsed(elapsed)}</span>
                )}
              </>
            )}
          </div>
          <div>
            {data && !showingStructure && (
              <>
                <span>
                  {formatPageRange(data.rows.length, offset, data.total)}
                </span>
                <button
                  aria-label="Previous page"
                  className="icon-button"
                  disabled={!!busy || offset === 0}
                  onClick={() => page(Math.max(0, offset - 200))}
                >
                  <ArrowLeft size={14} />
                </button>
                <button
                  aria-label="Next page"
                  className="icon-button"
                  disabled={!!busy || !data.hasMore}
                  onClick={() => page(offset + 200)}
                >
                  <ArrowRight size={14} />
                </button>
              </>
            )}
            <span className="keyboard-hint">
              {showingStructure
                ? "Shift + arrows to select · Ctrl C to copy"
                : mode === "table"
                  ? "Double-click to edit · Shift + arrows to select · Ctrl C to copy"
                  : "Ctrl Enter to run · Ctrl C to copy cells"}
            </span>
          </div>
        </footer>
      </main>
      {saveOpen && (
        <SaveQueryDialog
          library={library}
          existing={savedQuery}
          onClose={() => setSaveOpen(false)}
          onSave={(name, folderId) => {
            const id = savedId ?? crypto.randomUUID();
            setLibrary({
              ...library,
              queries: [
                ...library.queries.filter((query) => query.id !== id),
                { id, name, folderId, sql },
              ],
            });
            setSavedId(id);
            setScript(null);
            setLoadedSql("");
            setSaveOpen(false);
            setNotice("Query saved on this PC.");
          }}
        />
      )}
      {exportOpen && (
        <ExportDialog
          wholeTable={mode === "table"}
          onClose={() => setExportOpen(false)}
          onExport={(format, filtered) => {
            setExportOpen(false);
            void perform("Exporting", async (signal) => {
              const body =
                mode === "table"
                  ? {
                      table: {
                        ...tableRequest!,
                        filters: filtered ? tableRequest!.filters : [],
                      },
                      format,
                    }
                  : { resultId: result!.id, format };
              await download(
                endpoint("/export"),
                body,
                `${mode === "table" ? table!.name : "query-result"}.${format}`,
                signal,
              );
              setNotice("Export downloaded.");
            });
          }}
        />
      )}
    </div>
  );
}

function ObjectProperties({
  kind,
  properties,
}: {
  kind: TableId["kind"];
  properties: TableStructure["properties"];
}) {
  return (
    <section
      className="object-properties"
      aria-label={kind === "view" ? "View properties" : "Table properties"}
    >
      {properties.length ? (
        <dl>
          {properties.map((property) => (
            <div key={property.name}>
              <dt>{property.name}</dt>
              <dd className={property.value === null ? "null-cell" : ""}>
                {property.value ?? "NULL"}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="hint">This {kind} has no extended properties.</p>
      )}
    </section>
  );
}
