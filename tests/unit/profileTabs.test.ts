// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../src/App";
import type { ConnectionProfile, Session } from "../../src/types";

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
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  // Finish the workspace save queue before restoring the mocked fetch.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function json(value: unknown) {
  return new Response(JSON.stringify(value));
}
function button(scope: ParentNode, text: string) {
  const found = [...scope.querySelectorAll("button")].find((button) =>
    button.textContent?.trim().startsWith(text),
  );
  if (!found) throw new Error(`Button not found: ${text}`);
  return found;
}
async function click(scope: ParentNode, text: string) {
  await act(async () => button(scope, text).click());
}
const input = (label: string) =>
  [...document.querySelectorAll("dialog label")]
    .find((element) => element.textContent?.trim().startsWith(label))!
    .querySelector("input")!;
async function type(label: string, value: string) {
  const field = input(label);
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setValue.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const tabNames = () =>
  [...host.querySelectorAll(".connection-tab-name")].map(
    (name) => name.textContent,
  );

const session: Session = {
  id: "session",
  name: "Prod",
  color: "#c0392b",
  profileId: "p",
  server: "prod",
  database: "Sales",
  serverVersion: "test",
  catalog: [],
};
const tab = (id: string, disconnected = false) => ({
  id,
  name: "Prod",
  color: session.color,
  profileId: "p",
  sql: "",
  ...(disconnected ? { disconnected } : {}),
});

/** Renders App with one saved profile, answering its connects with `connect`. */
async function renderApp(
  drafts: ReturnType<typeof tab>[],
  connect: () => Promise<Response> = async () => json(session),
  authentication: "windows" | "connectionString" = "windows",
) {
  let profile: ConnectionProfile = {
    id: "p",
    name: "Prod",
    color: session.color!,
    folder: "",
    connection: {
      server: "prod",
      database: "Sales",
      authentication,
      username: "",
      password: null,
      encrypt: true,
      trustServerCertificate: false,
    },
  };
  const savedScratch: { id: string; name: string; profileId?: string }[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (path === "/api/workspace/scratch" && init?.method === "POST") {
        savedScratch.push(body);
        return new Response(null, { status: 204 });
      }
      if (path.startsWith("/api/workspace/") && init?.method === "POST")
        return new Response(null, { status: 204 });
      if (path === "/api/workspace/scratch") return json({ value: drafts });
      if (path.startsWith("/api/workspace/")) return json({ value: null });
      if (path === "/api/script-folders") return json([]);
      if (path === "/api/profiles" && init?.method === "POST") {
        profile = {
          ...profile,
          name: body.name,
          color: body.color,
          // The server keeps only server, database and user from a connection string;
          // these tests replace the string with one that has the same three.
          connection:
            authentication === "connectionString"
              ? profile.connection
              : { ...body.connection, password: null },
        };
        return json(profile);
      }
      if (path === "/api/profiles") return json([profile]);
      if (path === "/api/profiles/p/connect") return connect();
      throw new Error(`Unexpected request: ${path}`);
    }),
  );
  await act(async () => root.render(createElement(App)));
  return savedScratch;
}
async function edit(change: () => Promise<void>) {
  await click(host, "Add connection");
  await act(async () =>
    host
      .querySelector(".profile-row")!
      .dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      ),
  );
  await click(document, "Edit");
  await change();
  await click(host.querySelector("dialog")!, "Save only");
  await click(host.querySelector("dialog")!, "Cancel");
}
const rename = (name: string) => () => type("Connection name", name);
async function linkedTabs(saved: { id: string; profileId?: string }[][]) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  return saved.at(-1)!.map(({ id, profileId }) => ({ id, profileId }));
}

it("relabels tabs when only a profile's name changes, but not a live session's tab when its destination changes", async () => {
  const saved = await renderApp([tab("live"), tab("offline", true)]);
  expect(tabNames()).toEqual(["Prod", "Prod"]);
  expect(host.querySelectorAll(".connection-tab .connected")).toHaveLength(1);

  await edit(rename("Production"));
  expect(tabNames()).toEqual(["Production", "Production"]);
  expect(
    host.querySelector('[role="tabpanel"]:not([hidden]) .connection-card')!
      .textContent,
  ).toContain("Production");

  await edit(async () => {
    await type("Connection name", "Dev");
    await type("Server", "dev");
  });
  expect(tabNames()).toEqual(["Production", "Dev"]);
  // The live tab no longer belongs to the profile, so later saves leave it alone.
  await edit(rename("Development"));
  expect(tabNames()).toEqual(["Production", "Development"]);
  expect(await linkedTabs(saved)).toEqual([
    { id: "live", profileId: null },
    { id: "offline", profileId: "p" },
  ]);
});

it("does not link a reconnect that was in flight while its profile was pointed elsewhere", async () => {
  let answer!: (response: Response) => void;
  const saved = await renderApp(
    [tab("restoring")],
    () => new Promise((resolve) => (answer = resolve)),
  );
  expect(host.querySelector(".connection-tab .connected")).toBeNull();
  await edit(async () => {
    await type("Connection name", "Dev");
    await type("Server", "dev");
  });
  expect(tabNames()).toEqual(["Dev"]);
  // The server resolved the profile before the save, so this session is on Prod.
  await act(async () => answer(json(session)));
  expect(tabNames()).toEqual(["Prod"]);
  expect(host.querySelector(".connection-tab .connected")).not.toBeNull();
  await edit(rename("Development"));
  expect(tabNames()).toEqual(["Prod"]);
  expect(await linkedTabs(saved)).toEqual([
    { id: "restoring", profileId: null },
  ]);
});

it("treats a replaced connection string as a new destination even when server and database match", async () => {
  const saved = await renderApp(
    [tab("live")],
    async () => json(session),
    "connectionString",
  );
  await edit(async () => {
    await act(async () => input("Keep the saved connection string").click());
    await type("Connection name", "Prod read-only");
    await type(
      "Connection string",
      "Server=prod;Database=Sales;Integrated Security=True;ApplicationIntent=ReadOnly",
    );
  });
  expect(tabNames()).toEqual(["Prod"]);
  expect(await linkedTabs(saved)).toEqual([{ id: "live", profileId: null }]);
  await edit(rename("Prod reporting"));
  expect(tabNames()).toEqual(["Prod"]);
});
