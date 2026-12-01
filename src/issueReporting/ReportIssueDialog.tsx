import { useEffect, useId, useRef, useState } from "react";
import { version } from "../../package.json";
import { request } from "../api";
import { copyText } from "../clipboard";
import { openIssues } from "../desktopBridge";
import { Modal } from "../Modal";
import {
  copyReportText,
  detailsKey,
  retryDeadline,
  type Attempt,
  type DiagnosticPreview,
  type IssueEnvironment,
  type IssueResult,
  type ReportDetails,
} from "./report";

const emptyDraft = { summary: "", message: "", replyTo: "" };
const path = "/issue-report";
const cancelled = {
  reported: false,
  code: "cancelled",
  message:
    "Submission was cancelled. Retry this report to check whether it reached the service.",
} as const;

export function ReportIssueDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(emptyDraft);
  const [includeLogs, setIncludeLogs] = useState(false);
  const [preview, setPreview] = useState<DiagnosticPreview>();
  const [environment, setEnvironment] = useState<IssueEnvironment>();
  const [attempts, setAttempts] = useState(new Map<string, Attempt>());
  const [retryAt, setRetryAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [notice, setNotice] = useState("");
  const [openingIssues, setOpeningIssues] = useState(false);
  const [, refreshClock] = useState(0);
  const guidanceId = useId();
  const publicWarningId = useId();
  const submission = useRef<AbortController | null>(null);
  const diagnosticsRequest = useRef<AbortController | null>(null);
  const details: ReportDetails = {
    ...draft,
    includeLogs,
    ...(includeLogs && preview ? { diagnostics: preview } : {}),
  };
  const key = detailsKey(details);
  const attempt = attempts.get(key);
  const duplicate = attempt?.failure?.code === "duplicate_report";
  const deadline = duplicate ? undefined : retryDeadline(attempt);
  const now = Date.now();
  const expired = deadline !== undefined && now >= deadline;
  const waiting = now < retryAt;
  const conflict = attempt?.failure?.code === "report_id_conflict";
  const oversized = attempt?.failure?.code === "body_too_large";
  const showFallback =
    expired || [...attempts.values()].some((item) => item.failure);
  const blocked =
    !draft.message.trim() ||
    waiting ||
    expired ||
    duplicate ||
    oversized ||
    (includeLogs && !preview);

  useEffect(() => {
    if (!open || environment) return;
    const controller = new AbortController();
    void request<IssueEnvironment>(
      `${path}/environment`,
      undefined,
      controller.signal,
    )
      .then(setEnvironment)
      .catch(() => {
        if (!controller.signal.aborted)
          setNotice(
            "ExQL could not load app details. You can still write and submit your report.",
          );
      });
    return () => controller.abort();
  }, [open, environment]);

  useEffect(() => {
    if (!open) return;
    const next = Math.min(
      retryAt > now ? retryAt : Infinity,
      deadline !== undefined && deadline > now ? deadline : Infinity,
    );
    if (!Number.isFinite(next)) return;
    // Browser timers cannot represent delays above a signed 32-bit integer.
    const timer = window.setTimeout(
      () => refreshClock((tick) => tick + 1),
      Math.min(Math.max(0, next - Date.now()), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [open, now, retryAt, deadline]);

  useEffect(
    () => () => {
      submission.current?.abort();
      diagnosticsRequest.current?.abort();
    },
    [],
  );

  function saveAttempt(next: Attempt) {
    setAttempts((current) => new Map(current).set(key, next));
  }

  function close() {
    setSubmitted(false);
    submission.current?.abort();
    if (diagnosticsRequest.current) {
      diagnosticsRequest.current.abort();
      diagnosticsRequest.current = null;
      setIncludeLogs(false);
    }
    setNotice("");
    onClose();
  }

  async function toggleDiagnostics(checked: boolean) {
    diagnosticsRequest.current?.abort();
    diagnosticsRequest.current = null;
    setIncludeLogs(checked);
    setPreview(undefined);
    setNotice("");
    if (!checked) return;

    const controller = new AbortController();
    diagnosticsRequest.current = controller;
    try {
      const snapshot = await request<DiagnosticPreview>(
        `${path}/diagnostics`,
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted) setPreview(snapshot);
    } catch {
      if (!controller.signal.aborted) {
        setIncludeLogs(false);
        setNotice(
          "Could not prepare a safe diagnostic preview. You can send your report without logs.",
        );
      }
    } finally {
      if (diagnosticsRequest.current === controller)
        diagnosticsRequest.current = null;
    }
  }

  async function submit(separate = false) {
    const now = Date.now();
    if (
      submission.current ||
      blocked ||
      conflict !== separate ||
      now < retryAt ||
      (deadline !== undefined && now >= deadline)
    )
      return;
    const next = {
      id: separate ? crypto.randomUUID() : (attempt?.id ?? crypto.randomUUID()),
      startedAt: separate ? now : (attempt?.startedAt ?? now),
    };
    saveAttempt(next);
    setNotice("");
    setBusy(true);
    const controller = new AbortController();
    submission.current = controller;
    try {
      const result = await request<IssueResult>(
        path,
        { reportId: next.id, ...details },
        controller.signal,
      );
      if (result.reported) {
        setSubmitted(true);
        resetDraft();
        setAttempts(new Map());
      } else {
        saveAttempt({ ...next, failure: result });
        if (
          result.code !== "duplicate_report" &&
          result.retryAfterSeconds &&
          result.retryAfterSeconds > 0
        ) {
          const until = Date.now() + result.retryAfterSeconds * 1000;
          setRetryAt((current) => Math.max(current, until));
        }
      }
    } catch {
      saveAttempt({
        ...next,
        failure: controller.signal.aborted
          ? cancelled
          : {
              reported: false,
              code: "local_request_failed",
              message:
                "ExQL could not confirm submission. Your report is still here. Try again when the service is available.",
            },
      });
    } finally {
      submission.current = null;
      setBusy(false);
    }
  }

  function resetDraft() {
    diagnosticsRequest.current?.abort();
    diagnosticsRequest.current = null;
    setDraft(emptyDraft);
    setIncludeLogs(false);
    setPreview(undefined);
    setNotice("");
  }

  function copyReport() {
    const current = attempt ?? { id: crypto.randomUUID() };
    if (!attempt) saveAttempt(current);
    const platform = navigator.platform ?? "";
    const localEnvironment = environment ?? {
      appVersion: version,
      os: platform.startsWith("Win")
        ? "Windows"
        : platform.startsWith("Mac")
          ? "macOS"
          : platform.startsWith("Linux")
            ? "Linux"
            : "Unknown",
    };
    void copyText(
      copyReportText(details, localEnvironment, current.id),
      setNotice,
      "Report copied.",
    );
  }

  async function showIssues() {
    setOpeningIssues(true);
    setNotice("");
    try {
      await openIssues();
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setOpeningIssues(false);
    }
  }

  if (!open) return null;

  return (
    <Modal title="Report Issue" onClose={close} className="issue-dialog">
      {submitted ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            close();
          }}
        >
          <p role="status">Your issue report was submitted.</p>
          <footer className="modal-footer">
            <button className="primary">Done</button>
          </footer>
        </form>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label>
            Summary (optional)
            <input
              aria-describedby={guidanceId}
              value={draft.summary}
              maxLength={160}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, summary: event.target.value })
              }
            />
          </label>
          <label>
            Description (required)
            <textarea
              required
              aria-describedby={guidanceId}
              value={draft.message}
              maxLength={4000}
              rows={5}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, message: event.target.value })
              }
            />
          </label>
          <p id={guidanceId} className="hint">
            Don't paste SQL queries, connection strings, server/database names,
            or table data.
          </p>
          <label>
            Reply email (optional)
            <input
              type="email"
              autoComplete="email"
              value={draft.replyTo}
              maxLength={254}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, replyTo: event.target.value })
              }
            />
          </label>
          <p className="hint">
            ExQL sends your report to FireFun Games. Include only details you
            want to share.
          </p>
          <label className="check-label">
            <input
              type="checkbox"
              checked={includeLogs}
              disabled={busy}
              onChange={(event) => void toggleDiagnostics(event.target.checked)}
            />
            Include diagnostic logs
          </label>
          <p className="hint">
            ExQL and OS versions are always sent, even with logs off.
          </p>
          {includeLogs &&
            (preview ? (
              <pre
                className="issue-diagnostics"
                role="region"
                tabIndex={0}
                aria-label="Diagnostic logs preview"
              >
                {preview.text}
              </pre>
            ) : (
              <p role="status">Preparing diagnostic preview…</p>
            ))}
          {expired ? (
            <p role="alert" className="issue-error">
              The 23-hour retry window has ended. The previous delivery outcome
              is unknown. Use the options below to copy your report or open
              GitHub Issues.
            </p>
          ) : (
            attempt?.failure && (
              <p role="alert" className="issue-error">
                {attempt.failure.message}
              </p>
            )
          )}
          {busy && <p role="status">Submitting issue report…</p>}
          {waiting && !expired && (
            <p role="status">
              Retry available {new Date(retryAt).toLocaleString()}.
            </p>
          )}
          {notice && <p role="status">{notice}</p>}
          {showFallback && (
            <p id={publicWarningId} className="hint">
              GitHub issues are public — don't post queries, connection details,
              or data.
            </p>
          )}
          <footer className="modal-footer issue-actions">
            {showFallback && (
              <>
                <button type="button" onClick={copyReport}>
                  Copy Report
                </button>
                {includeLogs && preview && (
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        preview.text,
                        setNotice,
                        "Diagnostics copied.",
                      )
                    }
                  >
                    Copy Diagnostics
                  </button>
                )}
                <button
                  type="button"
                  aria-describedby={publicWarningId}
                  disabled={openingIssues}
                  onClick={() => void showIssues()}
                >
                  Open Public GitHub Issues
                </button>
              </>
            )}
            {busy ? (
              <button type="button" onClick={() => submission.current?.abort()}>
                Cancel submission
              </button>
            ) : duplicate ? (
              <button type="button" className="primary" onClick={resetDraft}>
                New Report
              </button>
            ) : conflict ? (
              <button
                type="button"
                className="primary"
                disabled={blocked}
                onClick={(event) => {
                  if (event.currentTarget.form?.reportValidity())
                    void submit(true);
                }}
              >
                Submit as separate report
              </button>
            ) : (
              <button className="primary" disabled={blocked}>
                {attempt?.failure ? "Retry submission" : "Submit report"}
              </button>
            )}
          </footer>
        </form>
      )}
    </Modal>
  );
}
