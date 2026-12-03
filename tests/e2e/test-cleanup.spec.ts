import { connection } from "../support/database";
import { cancelRunningQueries, expect, test } from "../support/fixtures";

test.describe("a connect still in flight when a test ends", () => {
  // Teardown happens after a test, so the second test checks what the first left.
  test.describe.configure({ mode: "serial" });
  let session: string | undefined;

  test("ends while the connect response is delayed", async ({ page }) => {
    let endTest!: () => void;
    const ended = new Promise<void>((resolve) => (endTest = resolve));
    await page.goto("/");
    await page.route("**/api/connect", async (route) => {
      const response = await route.fetch();
      session = (await response.json()).id;
      // Answers the page a second after the test body ends, well into teardown.
      await ended;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await route.fulfill({ response });
    });
    // Without the app's page id, the server never retires this session itself.
    await page.evaluate((connection) => {
      void fetch("/api/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Exql-Client": "1" },
        body: JSON.stringify(connection),
      }).then((response) => response.json());
    }, connection);
    await expect.poll(() => session).toBeDefined();
    endTest();
  });

  test("has its session closed by the page fixture", async ({ request }) => {
    // Run alone, there is no session, and any DELETE would report it as closed.
    expect(session).toBeTruthy();
    const response = await request.delete(`/api/sessions/${session}`);
    expect(response.status(), await response.text()).toBe(404);
  });
});

test("cleanup clicks only a visible Cancel button", async ({ page }) => {
  await page.setContent(`
    <output id="clicks"></output>
    <button class="cancel-button" onclick="clicks.textContent += 'visible'">Cancel</button>
    <button class="cancel-button" hidden onclick="clicks.textContent += 'hidden'">Cancel</button>
  `);
  await cancelRunningQueries(page);
  await expect(page.locator("#clicks")).toHaveText("visible");
});

test("cleanup does not wait for a disabled Cancel button", async ({ page }) => {
  await page.setContent(
    `<button class="cancel-button" disabled>Cancel</button>`,
  );
  await cancelRunningQueries(page);
  // The page fixture repeats this during teardown, where waiting would time out.
  await expect(page.locator(".cancel-button")).toBeDisabled();
});
