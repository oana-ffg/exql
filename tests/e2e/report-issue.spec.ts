import { test, expect } from "../support/fixtures";

test("a report whose receipt is lost is resent after the wait and stored once, with the fallbacks on offer", async ({
  page,
  context,
  issueIntake,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // Opening GitHub must not depend on the network; the URL is what matters.
  await context.route("https://github.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "GitHub Issues" }),
  );
  // The service stores the report, but its receipt never arrives.
  await issueIntake.failNextReport({
    status: 502,
    error: "delivery_failed",
    retryAfterSeconds: 5,
    afterStoring: true,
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

  const submitted = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/issue-report") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Submit report" }).click();
  // The host passes the service's Retry-After on to the dialog.
  expect(await (await submitted).json()).toEqual({
    reported: false,
    code: "delivery_failed",
    message:
      "The service could not confirm delivery. Try again after the wait.",
    retryAfterSeconds: 5,
  });
  await expect(dialog.getByRole("alert")).toHaveText(
    "The service could not confirm delivery. Try again after the wait.",
  );
  // The service's Retry-After holds the retry back.
  const retry = dialog.getByRole("button", { name: "Retry submission" });
  await expect(retry).toBeDisabled();
  await expect(
    dialog.getByRole("status").filter({ hasText: "Retry available" }),
  ).toBeVisible();
  await expect(dialog.getByLabel("Description (required)")).toHaveValue(
    description,
  );
  const [stored] = (await issueIntake.state()).accepted;

  // Meanwhile, the report can still reach the developers another way.
  await dialog.getByRole("button", { name: "Copy Report" }).click();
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
        `Report ID: ${stored.reportId}`,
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

  await expect(retry).toBeEnabled({ timeout: 10_000 });
  await retry.click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Your issue report was submitted.",
  );
  const intake = await issueIntake.state();
  expect(intake.accepted).toEqual([
    {
      reportId: stored.reportId,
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
  // The resend carried the same report, so the service recognized it.
  expect(intake.attempts.map(({ reportId }) => reportId)).toEqual([
    stored.reportId,
    stored.reportId,
  ]);
  expect(intake.requests).toEqual([
    "GET /v1/challenge",
    "POST /v1/reports",
    "GET /v1/challenge",
    "POST /v1/reports",
  ]);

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
  expect((await issueIntake.state()).requests).toEqual([]);

  await replyTo.fill("reporter@example.test");
  await dialog.getByRole("button", { name: "Submit report" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Your issue report was submitted.",
  );
  const { accepted } = await issueIntake.state();
  expect(accepted).toMatchObject([
    {
      message: "Export failed.",
      replyTo: "reporter@example.test",
      includeLogs: false,
    },
  ]);
  expect(accepted[0]).not.toHaveProperty("logs");
});
