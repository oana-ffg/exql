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
async function type(label: string, value: string) {
  const input = [...document.querySelectorAll("dialog label")]
    .find((element) => element.textContent?.trim().startsWith(label))!
    .querySelector("input")!;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const tabNames = () =>
  [...host.querySelectorAll(".connection-tab-name")].map(
    (name) => name.textContent,
  );

it("relabels tabs when only a profile's name changes, but not a live session's tab when its destination changes", async () => {
  let profile: ConnectionProfile = {
    id: "p",
    name: "Prod",
    color: "#c0392b",
    folder: "",
    connection: {
      server: "prod",
      database: "Sales",
      authentication: "windows",
      username: "",
      password: null,
      encrypt: true,
      trustServerCertificate: false,
    },
  };
  const session: Session = {
    id: "session",
    name: "Prod",
    color: profile.color,
    profileId: "p",
    server: "prod",
    database: "Sales",
    serverVersion: "test",
    catalog: [],
  };
  const drafts = [
    { id: "live", name: "Prod", color: profile.color, profileId: "p", sql: "" },
    {
      id: "offline",
      name: "Prod",
      color: profile.color,
      profileId: "p",
      sql: "",
      disconnected: true,
    },
  ];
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
          connection: { ...body.connection, password: null },
        };
        return json(profile);
      }
      if (path === "/api/profiles") return json([profile]);
      if (path === "/api/profiles/p/connect") return json(session);
      throw new Error(`Unexpected request: ${path}`);
    }),
  );
  async function edit(changes: Record<string, string>) {
    await click(host, "Add connection");
    await act(async () =>
      host
        .querySelector(".profile-row")!
        .dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        ),
    );
    await click(document, "Edit");
    for (const [label, value] of Object.entries(changes))
      await type(label, value);
    await click(host.querySelector("dialog")!, "Save only");
    await click(host.querySelector("dialog")!, "Cancel");
  }

  await act(async () => root.render(createElement(App)));
  expect(tabNames()).toEqual(["Prod", "Prod"]);
  expect(host.querySelectorAll(".connection-tab .connected")).toHaveLength(1);

  await edit({ "Connection name": "Production" });
  expect(tabNames()).toEqual(["Production", "Production"]);
  expect(
    host.querySelector('[role="tabpanel"]:not([hidden]) .connection-card')!
      .textContent,
  ).toContain("Production");

  await edit({ "Connection name": "Dev", Server: "dev" });
  expect(tabNames()).toEqual(["Production", "Dev"]);
  // The live tab no longer belongs to the profile, so later saves leave it alone.
  await edit({ "Connection name": "Development" });
  expect(tabNames()).toEqual(["Production", "Development"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(
    savedScratch.at(-1)!.map(({ id, name, profileId }) => ({
      id,
      name,
      profileId,
    })),
  ).toEqual([
    { id: "live", name: "Production", profileId: null },
    { id: "offline", name: "Development", profileId: "p" },
  ]);
});
