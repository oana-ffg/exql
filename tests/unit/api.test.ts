import { afterEach, expect, it, vi } from "vitest";
import { exportText, request } from "../../src/api";

afterEach(() => vi.unstubAllGlobals());

it("reports a failure without ExQL's JSON error body by its status", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<h1>Bad gateway</h1>", { status: 502 })),
  );
  const signal = new AbortController().signal;
  await expect(exportText("/sessions/s/export", {}, signal)).rejects.toThrow(
    "Request failed (502)",
  );
  await expect(request("/profiles")).rejects.toThrow("Request failed (502)");
});

it("reports ExQL's own error message for exports", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "Choose CSV or JSON." }), {
          status: 400,
        }),
    ),
  );
  await expect(
    exportText("/sessions/s/export", {}, new AbortController().signal),
  ).rejects.toThrow("Choose CSV or JSON.");
});

it.each(["null", "[]", '"text"', '{"error":5}', "{}"])(
  "falls back to the status for the JSON error body %s",
  async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 500 })),
    );
    await expect(request("/profiles")).rejects.toThrow("Request failed (500)");
  },
);
