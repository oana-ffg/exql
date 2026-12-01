using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Exql;

internal sealed record IssueReportRequest(Guid ReportId, string? Summary, string? Message, string? ReplyTo,
    bool IncludeLogs, DiagnosticPreview? Diagnostics);

internal sealed record IssueReport(Guid ReportId, string? Summary, string Message, string? ReplyTo,
    IssueEnvironment Environment, string? Logs)
{
    internal const int MaxBodyBytes = 65_536;
    private static readonly JsonSerializerOptions WireOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        // The payload is standalone UTF-8 JSON. Avoid escaping ordinary ASCII punctuation in user text.
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };
    private static readonly Regex PlainEmail = new(
        """\A[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z""",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static IssueReport Prepare(IssueReportRequest request, IssueDiagnostics diagnostics)
    {
        var id = request.ReportId.ToString("D");
        if (id[14] != '4' || id[19] is not ('8' or '9' or 'a' or 'b'))
            throw new InputException("The report ID is invalid.");
        var summary = OptionalLine(request.Summary, 160, "Summary");
        var message = Trim(request.Message);
        if (message.Length is 0 or > 4000)
            throw new InputException("Enter a description between 1 and 4,000 characters.");
        var replyTo = OptionalLine(request.ReplyTo, 254, "Reply email");
        if (replyTo is not null && (replyTo.IndexOf('@') > 64 || !replyTo.All(char.IsAscii) || !PlainEmail.IsMatch(replyTo)))
            throw new InputException("Enter one plain email address for replies.");

        string? logs = null;
        if (request.IncludeLogs)
        {
            var preview = request.Diagnostics;
            if (preview is null || !diagnostics.IsReviewedPreview(preview))
                throw new InputException("The diagnostic preview is unavailable. Turn diagnostic logs off and back on to review a new preview.");
            logs = preview.Text;
        }
        return new(request.ReportId, summary, message, replyTo, diagnostics.EnvironmentInfo, logs);
    }

    public byte[] Serialize(string challengeToken, string challengeNonce) => JsonSerializer.SerializeToUtf8Bytes(
        new
        {
            ReportId,
            challengeToken,
            challengeNonce,
            project = "exql",
            Environment.AppVersion,
            Environment.Os,
            Summary,
            Message,
            ReplyTo,
            includeLogs = Logs is not null,
            Logs
        }, WireOptions);

    private static string? OptionalLine(string? value, int limit, string label)
    {
        var trimmed = Trim(value);
        if (value?.Contains('\r') == true || value?.Contains('\n') == true || trimmed.Length > limit)
            throw new InputException($"{label} must be a single line of at most {limit} characters.");
        return trimmed.Length == 0 ? null : trimmed;
    }

    // Match JavaScript trim, including BOM and excluding the NEL character.
    private static string Trim(string? value)
    {
        if (value is null) return "";
        var start = 0;
        var end = value.Length;
        while (start < end && IsTrimSpace(value[start])) start++;
        while (end > start && IsTrimSpace(value[end - 1])) end--;
        return value[start..end];
    }

    private static bool IsTrimSpace(char c) => c == '\uFEFF' || (c != '\u0085' && char.IsWhiteSpace(c));
}
