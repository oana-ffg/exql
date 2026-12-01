export interface IssueEnvironment {
  appVersion: string;
  os: string;
}

export interface DiagnosticPreview {
  text: string;
  proof: string;
}

export interface ReportDetails {
  summary: string;
  message: string;
  replyTo: string;
  includeLogs: boolean;
  diagnostics?: DiagnosticPreview;
}

export type IssueResult =
  | { reported: true }
  | {
      reported: false;
      code: string;
      message: string;
      retryAfterSeconds?: number;
    };

export interface Attempt {
  id: string;
  startedAt?: number;
  failure?: Extract<IssueResult, { reported: false }>;
}

const retryWindow = 23 * 60 * 60 * 1000;

export function retryDeadline(attempt: Attempt | undefined) {
  return attempt?.startedAt === undefined
    ? undefined
    : attempt.startedAt + retryWindow;
}

export function detailsKey(details: ReportDetails) {
  return JSON.stringify([
    details.summary.trim(),
    details.message.trim(),
    details.replyTo.trim(),
    details.includeLogs,
    details.includeLogs ? details.diagnostics?.text : undefined,
  ]);
}

export function copyReportText(
  details: ReportDetails,
  environment: IssueEnvironment,
  id: string,
) {
  const summary = details.summary.trim();
  return [
    "Project: exql",
    `Version: ${environment.appVersion}`,
    `OS: ${environment.os}`,
    `Report ID: ${id}`,
    ...(summary ? [`Summary: ${summary}`] : []),
    "",
    details.message.trim(),
  ].join("\n");
}
