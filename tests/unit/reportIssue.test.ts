// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopMessage } from "../../src/desktopBridge";
import { ReportIssueDialog } from "../../src/issueReporting/ReportIssueDialog";

const diagnostic = {
  text: "ExQL version: 1.2.3\nOS: Windows (X64)\n- RunQuery: DatabaseError",
  proof: "server-signed-preview",
};
const description = "Opening a workspace cleared the filter.";
const replyTo = "reply@example.test";
const requestUrl = "/api/issue-report";
type Submit = (request: RequestInit) => Promise<Response>;
let host: HTMLDivElement;
let root: Root;
let submit: ReturnType<typeof vi.fn<Submit>>;
let copy: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<
  typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>
>;

function mount() {
  const [open, setOpen] = useState(true);
  return createElement(
    "div",
    null,
    createElement("button", { onClick: () => setOpen(true) }, "Report Issue"),
    createElement(ReportIssueDialog, { open, onClose: () => setOpen(false) }),
  );
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  submit = vi.fn<Submit>(async () =>
    Response.json({
      reported: false,
      code: "service_unavailable",
      message: "Try again later.",
    }),
  );
  fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    switch (url) {
      case `${requestUrl}/environment`:
        return Response.json({ appVersion: "1.2.3", os: "Windows (X64)" });
      case `${requestUrl}/diagnostics`:
        return Response.json(diagnostic);
      case requestUrl:
        return submit(init!);
      default:
        throw new Error(`Unexpected request ${url}`);
    }
  });
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(mount)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(
    (item) =>
      item.textContent?.trim() === label ||
      item.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
}

function field<T extends HTMLInputElement | HTMLTextAreaElement>(
  label: string,
): T {
  const element = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.includes(label),
  )?.control;
  if (!element) throw new Error(`Field not found: ${label}`);
  return element as T;
}

async function type(label: string, value: string) {
  const control = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(control),
      "value",
    )!.set!.call(control, value);
    control.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const click = (label: string) => act(async () => button(label).click());
const toggle = () => act(async () => field("Include diagnostic logs").click());
const payload = (index = 0) =>
  JSON.parse(submit.mock.calls[index][0].body as string);

it("labels the modal and keeps diagnostics off until requested", async () => {
  const dialog = host.querySelector("dialog")!;
  expect(
    document.getElementById(dialog.getAttribute("aria-labelledby")!)
      ?.textContent,
  ).toBe("Report Issue");
  expect(field<HTMLInputElement>("Include diagnostic logs").checked).toBe(
    false,
  );
  expect(host.textContent).toContain(
    "Don't paste SQL queries, connection strings, server/database names, or table data.",
  );
  expect(host.textContent).toContain(
    "ExQL and OS versions are always sent, even with logs off.",
  );
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `${requestUrl}/environment`,
  ]);
  expect(button("Submit report").disabled).toBe(true);
  await type("Description", description);
  await click("Submit report");
  expect(payload()).toMatchObject({ message: description, includeLogs: false });
  expect(payload()).not.toHaveProperty("diagnostics");
});

it("previews the exact opted-in text, keeps fallbacks private, and uses the native bridge", async () => {
  await type("Summary", "Workspace filter");
  await type("Description", description);
  await type("Reply email", replyTo);
  await toggle();
  const preview = host.querySelector('[aria-label="Diagnostic logs preview"]')!;
  expect(preview.textContent).toBe(diagnostic.text);
  await click("Submit report");
  expect(payload()).toMatchObject({
    replyTo,
    includeLogs: true,
    diagnostics: diagnostic,
  });
  await click("Copy Report");
  expect(copy.mock.lastCall?.[0]).toBe(
    `Project: exql\nVersion: 1.2.3\nOS: Windows (X64)\nReport ID: ${payload().reportId}\nSummary: Workspace filter\n\n${description}`,
  );
  await click("Copy Diagnostics");
  expect(copy.mock.lastCall?.[0]).toBe(diagnostic.text);

  let receiver: (message: DesktopMessage) => void;
  const postMessage = vi.fn(() =>
    receiver({ data: { type: "issues-opened", error: null } }),
  );
  vi.stubGlobal("chrome", {
    webview: {
      addEventListener: (_: string, handler: typeof receiver) => {
        receiver = handler;
      },
      removeEventListener: vi.fn(),
      postMessage,
    },
  });
  const external = vi.spyOn(window, "open");
  expect(host.textContent).toContain(
    "GitHub issues are public — don't post queries, connection details, or data.",
  );
  await click("Open Public GitHub Issues");
  expect(postMessage).toHaveBeenCalledWith("issues.open");
  expect(external).not.toHaveBeenCalled();
});

it("can remove diagnostics before trying again and changes the report identity", async () => {
  await type("Description", description);
  await toggle();
  await click("Submit report");
  await toggle();
  expect(host.querySelector(".issue-diagnostics")).toBeNull();
  expect(host.textContent).not.toContain("Copy Diagnostics");
  await click("Submit report");
  expect(payload(1).reportId).not.toBe(payload(0).reportId);
  expect(payload(1).includeLogs).toBe(false);
  expect(payload(1)).not.toHaveProperty("diagnostics");
});

it("preserves the form, respects Retry-After, and reuses the same ID after reopening", async () => {
  vi.useFakeTimers();
  submit.mockResolvedValueOnce(
    Response.json({
      reported: false,
      code: "report_pending",
      message: "Still being delivered.",
      retryAfterSeconds: 30,
    }),
  );
  submit.mockResolvedValueOnce(Response.json({ reported: true }));
  await type("Description", description);
  await click("Submit report");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Still being delivered.",
  );
  expect(button("Retry submission").disabled).toBe(true);
  await click("Close dialog");
  await click("Report Issue");
  expect(field<HTMLTextAreaElement>("Description").value).toBe(description);
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(button("Retry submission").disabled).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(button("Retry submission").disabled).toBe(false);
  expect(submit).toHaveBeenCalledTimes(1);
  await click("Retry submission");
  expect(payload(1)).toEqual(payload(0));
  expect(host.textContent).toContain("Your issue report was submitted.");
  await click("Done");
  await click("Report Issue");
  expect(field<HTMLInputElement>("Include diagnostic logs").checked).toBe(
    false,
  );
  expect(field<HTMLTextAreaElement>("Description").value).toBe("");
});

it("disables retries after 23 hours and keeps the fallback controls", async () => {
  vi.useFakeTimers();
  await type("Description", description);
  await click("Submit report");
  await act(async () => vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "previous delivery outcome is unknown",
  );
  expect(button("Retry submission").disabled).toBe(true);
  expect(button("Copy Report").disabled).toBe(false);
  expect(button("Open Public GitHub Issues").disabled).toBe(false);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("keeps exact duplicates terminal and starts a fresh draft for a new report", async () => {
  submit.mockResolvedValueOnce(
    Response.json({
      reported: false,
      code: "duplicate_report",
      message: "An identical report was recently submitted.",
      retryAfterSeconds: 3600,
    }),
  );
  await type("Description", description);
  await click("Submit report");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "An identical report was recently submitted.",
  );
  expect(host.textContent).not.toContain("Retry submission");
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(submit).toHaveBeenCalledTimes(1);

  await click("New Report");
  expect(field<HTMLTextAreaElement>("Description").value).toBe("");
  await type("Description", description);
  expect(button("New Report").disabled).toBe(false);
  await type("Description", "A different workspace problem.");
  await click("Submit report");
  expect(payload(1).reportId).not.toBe(payload(0).reportId);
});

it("requires an explicit separate report after an ID conflict", async () => {
  submit.mockResolvedValueOnce(
    Response.json({
      reported: false,
      code: "report_id_conflict",
      message: "Different report details.",
    }),
  );
  await type("Description", description);
  await click("Submit report");
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(submit).toHaveBeenCalledTimes(1);
  await click("Submit as separate report");
  expect(payload(1).reportId).not.toBe(payload(0).reportId);
});

it("cancels the request and preserves the report for the same-ID retry", async () => {
  submit.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new DOMException("cancelled", "AbortError")),
        );
      }),
  );
  await type("Description", description);
  await click("Submit report");
  await click("Cancel submission");
  expect(submit.mock.calls[0][0].signal?.aborted).toBe(true);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Submission was cancelled",
  );
  await click("Retry submission");
  expect(payload(1)).toEqual(payload(0));
});

it("can submit text when the safe preview fails", async () => {
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await toggle();
  expect(field<HTMLInputElement>("Include diagnostic logs").checked).toBe(
    false,
  );
  expect(host.textContent).toContain(
    "Could not prepare a safe diagnostic preview",
  );
  await type("Description", description);
  await click("Submit report");
  expect(payload()).toMatchObject({ includeLogs: false, message: description });
});
