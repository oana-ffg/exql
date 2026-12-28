import { connection } from "../support/database";
import { test, expect } from "../support/fixtures";
import { connectionColors } from "../../src/connectionColors";

test("connection colors persist and update open workspaces without reconnecting", async ({
  page,
  request,
}) => {
  const headers = { "X-Exql-Client": "1" };
  const name = `Color verification ${Date.now()}`;
  const ids: string[] = [];
  let connects = 0;
  // The page fixture reads these responses and closes the sessions they open.
  page.on("response", (response) => {
    if (
      /\/api\/profiles\/[^/]+\/connect$/.test(response.url()) &&
      response.ok()
    )
      connects++;
  });
  const css = (selector: string, property: string) =>
    page
      .locator(selector)
      .evaluate(
        (element, property) =>
          getComputedStyle(element).getPropertyValue(property).trim(),
        property,
      );
  const colorOf = (selector: string) => css(selector, "--connection-color");
  const toolbarBorder = () => css(".app-toolbar", "border-bottom-color");
  const activeTabBorder = () =>
    css(".connection-tab.active", "border-left-color");
  try {
    for (const [index, color] of ["#89b4fa", "#ef8d8d"].entries()) {
      const response = await request.post("/api/profiles", {
        headers,
        data: {
          name: `${name} ${index + 1}`,
          folder: "",
          color,
          connection,
        },
      });
      expect(response.ok()).toBe(true);
      ids.push((await response.json()).id);
    }
    await page.goto("/");
    for (const index of [1, 2]) {
      await page
        .getByRole("button", { name: "Add connection", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: `Connect to ${name} ${index}`,
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("tab", { name: `${name} ${index}`, exact: true }),
      ).toBeVisible();
      if (index === 1) {
        await page
          .getByRole("tabpanel")
          .getByRole("button", { name: "New query SQL", exact: true })
          .click();
        await page.locator(".cm-content").fill("SELECT 7;");
      }
    }
    await expect.poll(() => colorOf(".connection-tab.active")).toBe("#ef8d8d");
    await expect.poll(toolbarBorder).toBe("rgb(239, 141, 141)");
    expect(await activeTabBorder()).toBe("rgb(239, 141, 141)");
    await page.getByRole("tab", { name: `${name} 1`, exact: true }).click();
    await expect.poll(() => colorOf(".connection-tab.active")).toBe("#89b4fa");
    await expect.poll(toolbarBorder).toBe("rgb(137, 180, 250)");
    expect(await activeTabBorder()).toBe("rgb(137, 180, 250)");
    await page.getByRole("tabpanel").locator(".connection-card").click();
    await page
      .getByRole("button", { name: `Connect to ${name} 1`, exact: true })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    // Colors saved before the RAG palette remain editable as custom colors.
    await expect(page.getByLabel("Custom connection color")).toHaveValue(
      "#89b4fa",
    );
    await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
    for (const option of connectionColors) {
      await page.getByRole("radio", { name: option.name, exact: true }).check();
      await expect(page.getByLabel("Custom connection color")).toHaveValue(
        option.value,
      );
    }
    await page.screenshot({ path: "artifacts/connection-color-picker.png" });
    await page.getByRole("button", { name: "Save only", exact: true }).click();
    await page
      .getByRole("button", { name: "Close dialog", exact: true })
      .click();
    const darkRed = connectionColors.find(
      (option) => option.name === "Dark red",
    )!.value;
    await expect.poll(() => colorOf(".connection-tab.active")).toBe(darkRed);
    await expect.poll(toolbarBorder).toBe("rgb(189, 69, 69)");
    expect(await activeTabBorder()).toBe("rgb(189, 69, 69)");
    await expect
      .poll(() => colorOf(".app-shell:not([hidden]) .connection-card"))
      .toBe(darkRed);
    await expect(page.getByRole("tabpanel").locator(".cm-content")).toHaveText(
      "SELECT 7;",
    );
    expect(connects).toBe(2);
    const saved = await request.get("/api/profiles", { headers });
    expect(
      (await saved.json()).find(
        (profile: { id: string }) => profile.id === ids[0],
      ).color,
    ).toBe(darkRed);
    await page.screenshot({ path: "artifacts/colored-connections.png" });
    await expect
      .poll(() => page.evaluate(() => window.exqlPendingWrites))
      .toBe(0);
    await page.reload();
    await expect(
      page.getByRole("tab", { name: `${name} 1`, exact: true }),
    ).toBeVisible();
    await expect.poll(() => colorOf(".connection-tab.active")).toBe(darkRed);
    await page
      .getByRole("button", { name: "Add connection", exact: true })
      .click();
    await page
      .getByRole("button", { name: `Connect to ${name} 1`, exact: true })
      .click();
    // The new workspace opens beside the restored one once its connect succeeds.
    // Until then the restored workspace stays visible and already shows the color.
    await expect(
      page.getByRole("tab", { name: `${name} 1`, exact: true }),
    ).toHaveCount(2);
    await expect.poll(() => colorOf(".connection-tab.active")).toBe(darkRed);
    await expect.poll(toolbarBorder).toBe("rgb(189, 69, 69)");
    expect(await activeTabBorder()).toBe("rgb(189, 69, 69)");
    await expect
      .poll(() => colorOf(".app-shell:not([hidden]) .connection-card"))
      .toBe(darkRed);
  } finally {
    for (const id of ids)
      await request.delete(`/api/profiles/${id}`, { headers });
  }
});
