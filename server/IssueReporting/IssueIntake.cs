using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace Exql;

internal sealed record IssueResult(bool Reported, string? Code = null, string? Message = null, long? RetryAfterSeconds = null)
{
    public static IssueResult BodyTooLarge { get; } = new(false, "body_too_large",
        "This report exceeds the size limit. Shorten the description or turn off diagnostic logs.");
}

internal sealed class IssueIntake(HttpClient http)
{
    private sealed record Challenge(string? Token, int? Difficulty, DateTimeOffset? ExpiresAt);
    private sealed record Receipt(bool Ok, Guid ReportId, bool Duplicate);
    private sealed record Failure(string? Error, long? RetryAfterSeconds);

    public async Task<IssueResult> SubmitAsync(IssueReport report, CancellationToken ct)
    {
        if (report.Serialize("", "0").Length > IssueReport.MaxBodyBytes) return IssueResult.BodyTooLarge;

        try
        {
            var refreshedExpiry = false;
            var retriedChallenge = false;
            while (true)
            {
                using var challengeResponse = await http.GetAsync("/v1/challenge", ct);
                if (challengeResponse.StatusCode != HttpStatusCode.OK)
                    return await ReadFailureAsync(challengeResponse, ct);
                var challenge = await challengeResponse.Content.ReadFromJsonAsync<Challenge>(ct);
                if (challenge is not { Token: { } token, Difficulty: >= 0 and <= 24, ExpiresAt: { } expiresAt }
                    || string.IsNullOrWhiteSpace(token))
                    return Unavailable();

                // The exact body is checked again after solving, when the final nonce is known.
                if (report.Serialize(token, "0").Length > IssueReport.MaxBodyBytes) return IssueResult.BodyTooLarge;
                var nonce = await SolveBeforeExpiryAsync(token, challenge.Difficulty.Value, expiresAt, ct);
                var body = nonce is null ? null : report.Serialize(token, nonce);
                if (body is null || DateTimeOffset.UtcNow >= expiresAt)
                {
                    if (refreshedExpiry) return ChallengeFailed();
                    refreshedExpiry = true;
                    continue;
                }

                if (body.Length > IssueReport.MaxBodyBytes) return IssueResult.BodyTooLarge;
                using var content = new ByteArrayContent(body);
                content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                using var response = await http.PostAsync("/v1/reports", content, ct);
                if (response.StatusCode is HttpStatusCode.OK or HttpStatusCode.Created)
                {
                    var receipt = await response.Content.ReadFromJsonAsync<Receipt>(ct);
                    return receipt is { Ok: true } && receipt.ReportId == report.ReportId
                        && (response.StatusCode == HttpStatusCode.Created || receipt.Duplicate)
                        ? new(true) : Unavailable();
                }

                var failure = await ReadFailureAsync(response, ct);
                if (failure.Code != "invalid_challenge" || retriedChallenge) return failure;
                // Honor a delay if an intermediary supplied one, leaving the decision to retry with the user.
                if (failure.RetryAfterSeconds is > 0) return failure;
                retriedChallenge = true;
            }
        }
        catch (Exception error) when (error is HttpRequestException or IOException
            || (error is OperationCanceledException && !ct.IsCancellationRequested))
        {
            return new(false, "network_error", "Could not reach the issue reporting service. Try again when your connection is available.");
        }
        catch (Exception error) when (error is JsonException or NotSupportedException)
        {
            return Unavailable();
        }
    }

    private static async Task<string?> SolveBeforeExpiryAsync(string token, int difficulty, DateTimeOffset expiresAt, CancellationToken ct)
    {
        // The protocol issues five-minute challenges. Bound our work even if a response gives a later expiry.
        var remaining = expiresAt - DateTimeOffset.UtcNow;
        if (remaining <= TimeSpan.Zero) return null;
        using var solve = CancellationTokenSource.CreateLinkedTokenSource(ct);
        solve.CancelAfter(remaining < TimeSpan.FromMinutes(5) ? remaining : TimeSpan.FromMinutes(5));
        try { return await IssueProof.SolveAsync(token, difficulty, solve.Token); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && solve.IsCancellationRequested) { return null; }
    }

    private static IssueResult Unavailable() =>
        new(false, "service_unavailable", "Issue reporting is temporarily unavailable. Try again later.");

    private static IssueResult ChallengeFailed() =>
        new(false, "invalid_challenge", "The submission challenge expired or was rejected. Try again.");

    private static async Task<IssueResult> ReadFailureAsync(HttpResponseMessage response, CancellationToken ct)
    {
        Failure? failure = null;
        // A proxy can replace the JSON with an HTML or empty response. Preserve the HTTP status and retry header.
        try { failure = await response.Content.ReadFromJsonAsync<Failure>(ct); }
        catch (Exception error) when (error is JsonException or NotSupportedException)
        {
            return WithRetryDelay(response, FailureFor(response.StatusCode, null), null);
        }
        return WithRetryDelay(response, FailureFor(response.StatusCode, failure?.Error), failure?.RetryAfterSeconds);
    }

    private static IssueResult FailureFor(HttpStatusCode status, string? code) => ((int)status, code) switch
    {
        (400, "invalid_challenge") => ChallengeFailed(),
        (400, _) => new(false, "invalid_report", "The service could not accept this report. Review the form and try again."),
        (409, "report_pending") => new(false, "report_pending", "This report is still being delivered. Retry after the wait to check its outcome."),
        (409, "report_id_conflict") => new(false, "report_id_conflict", "This report ID belongs to an unresolved submission with different details. You can restore those details or submit this as a separate report."),
        (413, _) => IssueResult.BodyTooLarge,
        (415, _) => new(false, "unsupported_media_type", "The service could not read the report format. You can copy the report and use GitHub Issues."),
        (429, "duplicate_report") => new(false, "duplicate_report", "An identical report was recently submitted or is still being delivered."),
        (429, _) => new(false, "rate_limited", "Too many reports or challenges were requested. Try again after the wait."),
        (502, _) => new(false, "delivery_failed", "The service could not confirm delivery. Try again after the wait.", 30),
        _ => Unavailable()
    };

    private static IssueResult WithRetryDelay(HttpResponseMessage response, IssueResult result, long? jsonSeconds)
    {
        var header = response.Headers.RetryAfter;
        var delay = header?.Delta ?? (header?.Date is { } date ? date - DateTimeOffset.UtcNow : (TimeSpan?)null);
        var seconds = delay is { } wait ? (long)Math.Ceiling(wait.TotalSeconds) : jsonSeconds ?? result.RetryAfterSeconds;
        return seconds is > 0 ? result with { RetryAfterSeconds = seconds } : result with { RetryAfterSeconds = null };
    }
}
