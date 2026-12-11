// A local stand-in for the issue intake service. Playwright starts it before
// the test host, which sends every issue report here instead of to the real
// service. Like that service, it issues proof-of-work challenges, rejects
// reports without a valid proof and answers a resent report with a duplicate
// receipt. Journeys drive and inspect it through /test/* (tests/support/issueIntake.ts).
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const difficulty = 8;
const port = Number(process.env.EXQL_TEST_INTAKE_PORT);
if (!Number.isInteger(port) || port <= 0)
  throw new Error("EXQL_TEST_INTAKE_PORT must name the fake intake port.");

let state;
function reset() {
  state = {
    // Every request to the service API, valid or not.
    requests: [],
    // Every report posted with a valid proof, including rejected attempts.
    attempts: [],
    // The reports the service stored.
    accepted: [],
    // Requests this fake could not handle. Journeys fail on them.
    errors: [],
    failures: [],
    tokens: new Set(),
  };
}
reset();

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

const sameReport = (first, second) => {
  const content = ({ challengeToken, challengeNonce, ...rest }) =>
    JSON.stringify(rest);
  return content(first) === content(second);
};

async function handleService(request, reply) {
  state.requests.push(`${request.method} ${request.url}`);
  if (request.method === "GET" && request.url === "/v1/challenge") {
    const token = randomUUID();
    state.tokens.add(token);
    return reply(200, {
      token,
      difficulty,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
  }
  if (request.method !== "POST" || request.url !== "/v1/reports")
    return reply(404, { error: "not_found" });
  if (request.headers["content-type"] !== "application/json")
    return reply(415, { error: "unsupported_media_type" });
  const report = await readJson(request);
  const proof = createHash("sha256")
    .update(`${report.challengeToken}:${report.challengeNonce}`)
    .digest();
  // Each challenge is single use, and difficulty 8 needs a zero first byte.
  if (!state.tokens.delete(report.challengeToken) || proof[0] !== 0)
    return reply(400, { error: "invalid_challenge" });
  state.attempts.push(report);
  const stored = state.accepted.find(
    ({ reportId }) => reportId === report.reportId,
  );
  if (stored && !sameReport(stored, report))
    return reply(409, { error: "report_id_conflict" });
  const failure = state.failures.shift();
  if (!stored && (!failure || failure.afterStoring))
    state.accepted.push(report);
  if (failure)
    return reply(
      failure.status,
      { error: failure.error },
      failure.retryAfterSeconds,
    );
  return reply(stored ? 200 : 201, {
    ok: true,
    reportId: report.reportId,
    duplicate: !!stored,
  });
}

async function handleControl(request, reply) {
  if (request.method === "POST" && request.url === "/test/reset") {
    reset();
    return reply(204);
  }
  if (request.method === "POST" && request.url === "/test/fail-next-report") {
    state.failures.push(await readJson(request));
    return reply(204);
  }
  if (request.method === "GET" && request.url === "/test/state") {
    const { requests, attempts, accepted, errors } = state;
    return reply(200, { requests, attempts, accepted, errors });
  }
  return reply(404, { error: "not_found" });
}

createServer((request, response) => {
  const reply = (status, body, retryAfter) => {
    response.writeHead(status, {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}),
    });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const handle = request.url.startsWith("/test/")
    ? handleControl
    : handleService;
  handle(request, reply).catch((error) => {
    state.errors.push(error.stack ?? String(error));
    reply(500);
  });
}).listen(port, "127.0.0.1", () =>
  console.log(`Fake issue intake listening on http://127.0.0.1:${port}`),
);
