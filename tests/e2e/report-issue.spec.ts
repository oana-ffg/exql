import { test, expect } from "../support/fixtures";

test("a reviewed report with diagnostics reaches the intake service once, through a retry and the fallbacks", async ({
  page,
  context,
  issueIntake,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // Opening GitHub must not depend on the network; the URL is what matters.
  await context.route("https://github.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "GitHub Issues" }),
  );
  issueIntake.failNextReport({
    status: 503,
    error: "unavailable",
    retryAfterSeconds: 1,
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Report Issue" }).click();
  const dialog = page.getByRole("dialog", { name: "Report Issue" });
  await expect(dialog.getByLabel("Summary (optional)")).toBeFocused();
  const summary = "Workspace lost";
  const description = "A workspace did not reopen. æøå 日本語";
  await dialog.getByLabel("Summary (optional)").fill(summary);
  await dialog.getByLabel("Description (required)").fill(description);
  await dialog
    .getByLabel("Reply email (optional)")
    .fill("reporter@example.test");
  const logs = dialog.getByLabel("Include diagnostic logs");
  await expect(logs).not.toBeChecked();
  const preview = dialog.getByRole("region", {
    name: "Diagnostic logs preview",
  });
  await expect(preview).toHaveCount(0);
  await logs.check();
  await expect(preview).toContainText("ExQL version:");
  const reviewed = (await preview.textContent())!;
  const [, appVersion, os] = reviewed.match(
    /^ExQL version: (.+)\nOS: (.+?)(?:\n|$)/,
  )!;

  await dialog.getByRole("button", { name: "Submit report" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Issue reporting is temporarily unavailable. Try again later.",
  );
  await expect(dialog.getByLabel("Description (required)")).toHaveValue(
    description,
  );
  expect(issueIntake.accepted).toEqual([]);

  // While the service is down, the report can still reach the developers.
  await dialog.getByRole("button", { name: "Copy Report" }).click();
  const [{ reportId }] = issueIntake.attempts;
  await expect
    .poll(async () =>
      (await page.evaluate(() => navigator.clipboard.readText())).replaceAll(
        "\r\n",
        "\n",
      ),
    )
    .toBe(
      [
        "Project: exql",
        `Version: ${appVersion}`,
        `OS: ${os}`,
        `Report ID: ${reportId}`,
        `Summary: ${summary}`,
        "",
        description,
      ].join("\n"),
    );
  const issues = dialog.getByRole("button", {
    name: "Open Public GitHub Issues",
  });
  await expect(issues).toHaveAccessibleDescription(
    "GitHub issues are public — don't post queries, connection details, or data.",
  );
  const popup = page.waitForEvent("popup");
  await issues.click();
  const github = await popup;
  await expect(github).toHaveURL("https://github.com/oana-ffg/exql/issues");
  await github.close();

  // The retry waits out the service's Retry-After and resends the same report.
  await dialog.getByRole("button", { name: "Retry submission" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Your issue report was submitted.",
  );
  expect(issueIntake.attempts).toHaveLength(2);
  expect(issueIntake.accepted).toEqual([
    {
      reportId,
      challengeToken: expect.any(String),
      challengeNonce: expect.any(String),
      project: "exql",
      appVersion,
      os,
      summary,
      message: description,
      replyTo: "reporter@example.test",
      includeLogs: true,
      logs: reviewed,
    },
  ]);
  expect(issueIntake.attempts[1]).toEqual(issueIntake.accepted[0]);

  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Report Issue" }).click();
  await expect(dialog.getByLabel("Description (required)")).toHaveValue("");
  await expect(dialog.getByLabel("Include diagnostic logs")).not.toBeChecked();
});

test("a report the host rejects never leaves the machine and can be corrected", async ({
  page,
  issueIntake,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Report Issue" }).click();
  const dialog = page.getByRole("dialog", { name: "Report Issue" });
  await dialog.getByLabel("Description (required)").fill("Export failed.");
  // The browser accepts this address, but replies need a routable domain.
  const replyTo = dialog.getByLabel("Reply email (optional)");
  await replyTo.fill("reporter@localhost");
  await dialog.getByRole("button", { name: "Submit report" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Enter one plain email address for replies.",
  );
  expect(issueIntake.attempts).toEqual([]);

  await replyTo.fill("reporter@example.test");
  await dialog.getByRole("button", { name: "Submit report" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Your issue report was submitted.",
  );
  expect(issueIntake.accepted).toMatchObject([
    {
      message: "Export failed.",
      replyTo: "reporter@example.test",
      includeLogs: false,
    },
  ]);
  expect(issueIntake.accepted[0]).not.toHaveProperty("logs");
});
