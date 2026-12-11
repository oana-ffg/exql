import {
  test as base,
  expect,
  type Page,
  type Request,
} from "@playwright/test";
import { databaseName, DisposableDatabase } from "./database";
import { FakeIssueIntake } from "./issueIntake";

export { expect };

// Checks and clicks in one step inside the page. The button can disappear or be
// disabled at any moment, and a locator click would wait until the test times out.
export const cancelRunningQueries = (page: Page) =>
  page
    .evaluate(() => {
      for (const button of document.querySelectorAll<HTMLButtonElement>(
        ".cancel-button",
      ))
        if (button.checkVisibility()) button.click();
    })
    .catch((error: Error) => {
      // A navigation discards the page that was running the query.
      if (!error.message.includes("Execution context was destroyed"))
        throw error;
    });

export const test = base.extend<{
  isolatedDatabase: void;
  issueIntake: FakeIssueIntake;
}>({
  // The test host reports issues to this port (see playwright.config.ts).
  issueIntake: async ({}, use) => {
    const intake = await new FakeIssueIntake().start(
      Number(process.env.EXQL_TEST_INTAKE_PORT),
    );
    try {
      await use(intake);
    } finally {
      await intake.stop();
    }
    expect(intake.errors).toEqual([]);
  },
  page: async ({ page, request }, use) => {
    const sessions = new Set<string>();
    const connects: Promise<void>[] = [];
    // Follows requests rather than responses, so teardown also waits for a connect
    // still in flight when the test ends. Its response would otherwise arrive while
    // the context closes, failing the test and leaving its session open.
    const track = (connect: Request) => {
      if (/\/api\/(connect|profiles\/[^/]+\/connect)$/.test(connect.url()))
        connects.push(
          // Null when the request failed, such as when a reload aborted it.
          connect.response().then(async (response) => {
            if (!response?.ok()) return;
            try {
              sessions.add((await response.json()).id);
            } catch (error) {
              // A reload discards the bodies of responses it interrupted.
              if (
                !(error as Error).message.includes(
                  "No resource with given identifier",
                )
              )
                throw error;
            }
          }),
        );
    };
    page.on("request", track);
    await use(page);
    // Teardown waits only for connects started during the test. A later one could
    // end with the context, and nothing would observe its failure.
    page.off("request", track);
    try {
      // The body of a response interrupted by a reload may never arrive, so stop
      // waiting. A session still unknown then stays open: the server retires the
      // app's sessions when a later page load connects.
      await Promise.race([
        Promise.all(connects),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
    } finally {
      try {
        // Aborting a failed journey's query also releases its per-session gate.
        if (!page.isClosed()) await cancelRunningQueries(page);
      } finally {
        for (const id of sessions) {
          const response = await request.delete(`/api/sessions/${id}`);
          expect([204, 404], await response.text()).toContain(
            response.status(),
          );
        }
      }
    }
  },
  isolatedDatabase: [
    async ({ request }, use) => {
      const database = await new DisposableDatabase(databaseName).create();
      try {
        for (const key of ["scratch", "library", "settings"]) {
          const response = await request.post(`/api/workspace/${key}`, {
            data: null,
          });
          expect(response.ok(), await response.text()).toBe(true);
        }
        await use();
      } finally {
        try {
          const folders = await request.get("/api/script-folders");
          expect(folders.ok(), await folders.text()).toBe(true);
          for (const { id } of await folders.json()) {
            const response = await request.delete(`/api/script-folders/${id}`);
            expect(response.ok(), await response.text()).toBe(true);
          }
          const profiles = await request.get("/api/profiles");
          expect(profiles.ok(), await profiles.text()).toBe(true);
          for (const { id } of await profiles.json()) {
            const response = await request.delete(`/api/profiles/${id}`);
            expect(response.ok(), await response.text()).toBe(true);
          }
        } finally {
          await database.dispose();
        }
      }
    },
    { auto: true },
  ],
});
