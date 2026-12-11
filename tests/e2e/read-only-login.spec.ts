import {
  databaseName,
  DisposableLogin,
  sqlLoginsAccepted,
  tableRows,
} from "../support/database";
import { cancelRunningQueries, expect, test } from "../support/fixtures";
import { connect, editCell, gridCell, openTable, runSql } from "../support/ui";

// The trace would record the login's password as it is typed.
test.use({ trace: "off" });

test("a read-only login can browse, but SQL Server refuses its grid save and SQL mutations", async ({
  page,
}) => {
  test.skip(
    !(await sqlLoginsAccepted()),
    "The server accepts only Windows authentication, so no read-only SQL login can be created; CI servers accept SQL logins.",
  );
  const reader = await new DisposableLogin().create(databaseName);
  try {
    await page.goto("/");
    await connect(page, databaseName, reader);
    const before = await tableRows(databaseName, "WorkItems");
    await openTable(page);
    await editCell(page, 0, "Title", "Not allowed");
    const saved = page.waitForResponse((response) =>
      response.url().endsWith("/edit"),
    );
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    expect((await saved).status()).toBe(400);
    await expect(page.getByRole("alert")).toContainText(
      "UPDATE permission was denied",
    );
    // The refused edit stays staged, so it can be copied or saved elsewhere.
    await expect(
      page.getByText("1 unsaved cell", { exact: true }),
    ).toBeVisible();
    await expect(await gridCell(page, 0, "Title")).toHaveText("Not allowed");
    expect(await tableRows(databaseName, "WorkItems")).toEqual(before);

    page.once("dialog", (dialog) => dialog.accept());
    await page
      .getByRole("button", { name: "Discard changes", exact: true })
      .click();
    const deleted = await runSql(page, "DELETE dbo.WorkItems WHERE Id=1;");
    expect(deleted.status()).toBe(400);
    await expect(page.getByRole("alert")).toContainText(
      "DELETE permission was denied",
    );
    expect(await tableRows(databaseName, "WorkItems")).toEqual(before);
  } finally {
    try {
      // A failed journey can leave a request running as the reader.
      if (!page.isClosed()) await cancelRunningQueries(page);
    } finally {
      await reader.dispose();
    }
  }
});
