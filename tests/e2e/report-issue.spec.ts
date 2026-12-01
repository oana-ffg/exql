import { expect, test } from "@playwright/test";

test("opens Report Issue from the toolbar and sends the reviewed diagnostics", async ({
  page,
}) => {
  const submitted: Array<{
    reportId: string;
    message: string;
    includeLogs: boolean;
    diagnostics: { text: string; proof: string };
  }> = [];

  // Use the real local host for the preview and intercept submission before it can send a report.
  await page.route("**/api/issue-report", async (route) => {
    submitted.push(route.request().postDataJSON());
    await route.fulfill({
      json:
        submitted.length === 1
          ? {
              reported: false,
              code: "service_unavailable",
              message: "Try again later.",
            }
          : { reported: true },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Report Issue" }).click();
  const dialog = page.getByRole("dialog", { name: "Report Issue" });
  await expect(dialog.getByLabel("Summary (optional)")).toBeFocused();
  const logs = dialog.getByLabel("Include diagnostic logs");
  const description = "A workspace did not reopen.";
  await dialog.getByLabel("Description (required)").fill(description);
  await expect(logs).not.toBeChecked();
  const preview = dialog.getByRole("region", {
    name: "Diagnostic logs preview",
  });
  await expect(preview).toHaveCount(0);
  await logs.check();
  await expect(preview).toContainText("ExQL version:");
  const text = await preview.textContent();

  await dialog.getByRole("button", { name: "Submit report" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Try again later.");
  await expect(dialog.getByLabel("Description (required)")).toHaveValue(
    description,
  );
  await expect(
    dialog.getByRole("button", { name: "Copy Report" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Open Public GitHub Issues" }),
  ).toHaveAccessibleDescription(
    "GitHub issues are public — don't post queries, connection details, or data.",
  );
  expect(submitted[0]).toMatchObject({
    message: description,
    includeLogs: true,
    diagnostics: { text },
  });

  await dialog.getByRole("button", { name: "Retry submission" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Your issue report was submitted.",
  );
  expect(submitted[1]).toEqual(submitted[0]);
});
