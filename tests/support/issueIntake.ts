import { expect } from "@playwright/test";

/** The body ExQL posts to the issue intake service's /v1/reports. */
type IntakeReport = {
  reportId: string;
  challengeToken: string;
  challengeNonce: string;
  project: string;
  appVersion: string;
  os: string;
  summary?: string;
  message: string;
  replyTo?: string;
  includeLogs: boolean;
  logs?: string;
};

type IntakeState = {
  /** Every request to the service API, as "METHOD /path". */
  requests: string[];
  /** Every report posted with a valid proof, including rejected attempts. */
  attempts: IntakeReport[];
  /** The reports the service stored. */
  accepted: IntakeReport[];
  errors: string[];
};

/**
 * Drives the fake issue intake service (scripts/ci/fake-issue-intake.mjs)
 * that the test host sends reports to.
 */
export class IssueIntake {
  private readonly base = `http://127.0.0.1:${process.env.EXQL_TEST_INTAKE_PORT}`;

  private async control(path: string, body?: unknown) {
    const response = await fetch(`${this.base}/test/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? null),
    });
    expect(response.status, await response.text()).toBe(204);
  }

  reset() {
    return this.control("reset");
  }

  /**
   * Rejects the next report that has a valid proof. With `afterStoring`, the
   * service stores the report and only its receipt is lost.
   */
  failNextReport(failure: {
    status: number;
    error: string;
    retryAfterSeconds?: number;
    afterStoring?: boolean;
  }) {
    return this.control("fail-next-report", failure);
  }

  async state(): Promise<IntakeState> {
    const response = await fetch(`${this.base}/test/state`);
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.json();
  }
}
