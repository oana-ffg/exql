import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/** The body ExQL posts to the issue intake service's /v1/reports. */
export type IntakeReport = {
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

type Failure = { status: number; error: string; retryAfterSeconds?: number };

/**
 * A local stand-in for the issue intake service, so journeys submit reports
 * through the real host without filing them with the real service. Like that
 * service, it issues proof-of-work challenges and rejects reports without a
 * valid proof.
 */
export class FakeIssueIntake {
  static readonly difficulty = 8;
  /** Every report posted with a valid proof, including rejected attempts. */
  readonly attempts: IntakeReport[] = [];
  /** The reports the service accepted. */
  readonly accepted: IntakeReport[] = [];
  /** Requests the fake could not handle. The fixture fails the journey with them. */
  readonly errors: Error[] = [];
  private readonly failures: Failure[] = [];
  private readonly tokens = new Set<string>();
  private readonly server: Server = createServer((request, response) => {
    this.handle(request, response).catch((error: Error) => {
      this.errors.push(error);
      response.writeHead(500).end();
    });
  });

  /** The next valid report is rejected with this failure instead. */
  failNextReport(failure: Failure) {
    this.failures.push(failure);
  }

  async start(port: number) {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", resolve);
    });
    return this;
  }

  stop() {
    return new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const reply = (status: number, body: unknown, retryAfter?: number) => {
      response.writeHead(status, {
        "Content-Type": "application/json",
        ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}),
      });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" && request.url === "/v1/challenge") {
      const token = randomUUID();
      this.tokens.add(token);
      return reply(200, {
        token,
        difficulty: FakeIssueIntake.difficulty,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      });
    }
    if (request.method !== "POST" || request.url !== "/v1/reports")
      return reply(404, { error: "not_found" });
    if (request.headers["content-type"] !== "application/json")
      return reply(415, { error: "unsupported_media_type" });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const report = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const proof = createHash("sha256")
      .update(`${report.challengeToken}:${report.challengeNonce}`)
      .digest();
    // Each challenge is single use, and difficulty 8 needs a zero first byte.
    if (!this.tokens.delete(report.challengeToken) || proof[0] !== 0)
      return reply(400, { error: "invalid_challenge" });
    this.attempts.push(report);
    const failure = this.failures.shift();
    if (failure)
      return reply(
        failure.status,
        { error: failure.error },
        failure.retryAfterSeconds,
      );
    this.accepted.push(report);
    return reply(201, {
      ok: true,
      reportId: report.reportId,
      duplicate: false,
    });
  }
}
