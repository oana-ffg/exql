using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Exql;
using Xunit;

namespace Exql.Server.Tests;

public sealed class IssueReportingTests
{
    private static readonly Guid ReportId = Guid.NewGuid();

    [Theory]
    [InlineData(0, 0xff, 0xff, true)]
    [InlineData(8, 0x00, 0xff, true)]
    [InlineData(8, 0x01, 0x00, false)]
    [InlineData(12, 0x00, 0x0f, true)]
    [InlineData(12, 0x00, 0x10, false)]
    [InlineData(12, 0x01, 0x00, false)]
    [InlineData(24, 0x00, 0x00, true)]
    public void ChecksLeadingBits(int difficulty, byte first, byte second, bool expected) =>
        Assert.Equal(expected, IssueProof.HasLeadingZeroBits([first, second, 0, 255], difficulty));

    [Theory]
    [InlineData(0)]
    [InlineData(8)]
    [InlineData(12)]
    public async Task FindsValidPrintableNonces(int difficulty)
    {
        const string token = "opaque-token";
        var nonce = await IssueProof.SolveAsync(token, difficulty, CancellationToken.None);
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{token}:{nonce}")));
        if (difficulty == 0) Assert.Equal("0", nonce);
        else Assert.StartsWith(new string('0', difficulty / 4), hash);
        Assert.InRange(nonce.Length, 1, 64);
        Assert.All(nonce, character => Assert.InRange(character, ' ', '~'));
    }

    [Fact]
    public async Task CanCancelProofComputation()
    {
        using var cancellation = new CancellationTokenSource();
        var proof = IssueProof.SolveAsync("cancellation-example", 24, cancellation.Token);
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => proof);
    }

    [Fact]
    public void SerializesOnlyTheProtocolFieldsAndOmitsUnsharedDiagnostics()
    {
        var diagnostics = new IssueDiagnostics("v1.2.3", null);
        var report = IssueReport.Prepare(new(ReportId, "  Summary  ", "  A 😀\nB  ", "   ", false, diagnostics.Preview()), diagnostics);
        using var payload = JsonDocument.Parse(report.Serialize("opaque", "0"));
        var root = payload.RootElement;
        Assert.Equal(new[] { "appVersion", "challengeNonce", "challengeToken", "includeLogs", "message", "os", "project", "reportId", "summary" },
            root.EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(ReportId, root.GetProperty("reportId").GetGuid());
        Assert.Equal("exql", root.GetProperty("project").GetString());
        Assert.Equal("1.2.3", root.GetProperty("appVersion").GetString());
        Assert.Equal(diagnostics.EnvironmentInfo.Os, root.GetProperty("os").GetString());
        Assert.Equal("opaque", root.GetProperty("challengeToken").GetString());
        Assert.Equal("0", root.GetProperty("challengeNonce").GetString());
        Assert.Equal("Summary", root.GetProperty("summary").GetString());
        Assert.Equal("A 😀\nB", root.GetProperty("message").GetString());
        Assert.False(root.GetProperty("includeLogs").GetBoolean());
    }

    [Fact]
    public void ValidatesUtf16LengthsAndOptionalEmailBeforeTransport()
    {
        var diagnostics = new IssueDiagnostics(null, null);
        var input = new IssueReportRequest(ReportId, "\r\n Summary \n", string.Concat(Enumerable.Repeat("😀", 2000)),
            "\nreply+exql@example.test\r\n", false, null);
        var report = IssueReport.Prepare(input, diagnostics);
        Assert.Equal(4000, report.Message.Length);
        Assert.Equal("Summary", report.Summary);
        Assert.Equal("reply+exql@example.test", report.ReplyTo);
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Message = input.Message + "A" }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Message = "\t\uFEFF " }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Summary = "First\nSecond" }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { ReplyTo = "Name <reply@example.test>" }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { ReplyTo = "reply@example" }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { ReportId = Guid.CreateVersion7() }, diagnostics));
    }

    [Fact]
    public void SendsOnlyTheReviewedDiagnosticSnapshot()
    {
        var diagnostics = new IssueDiagnostics("1.2.3", () => "141.0.3537.99");
        for (var index = 0; index < 60; index++)
            diagnostics.Record(DiagnosticOperation.RunQuery, DiagnosticOutcome.DatabaseError);
        var preview = diagnostics.Preview();
        diagnostics.Record(DiagnosticOperation.SaveEdits, DiagnosticOutcome.Completed);
        var input = new IssueReportRequest(ReportId, null, "Example", "reply@example.test", true, preview);
        var report = IssueReport.Prepare(input, diagnostics);
        using var json = JsonDocument.Parse(report.Serialize("opaque", "0"));

        Assert.Contains("WebView2 runtime version: 141.0.3537.99", preview.Text);
        Assert.Equal(30, preview.Text.Split('\n').Count(line => line == "- RunQuery: DatabaseError"));
        Assert.True(json.RootElement.GetProperty("includeLogs").GetBoolean());
        Assert.Equal("reply@example.test", json.RootElement.GetProperty("replyTo").GetString());
        Assert.Equal(preview.Text, json.RootElement.GetProperty("logs").GetString());
        Assert.DoesNotContain("SaveEdits", preview.Text);
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Diagnostics = null }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Diagnostics = preview with { Proof = new string('Z', 64) } }, diagnostics));
        Assert.Throws<InputException>(() => IssueReport.Prepare(input with { Diagnostics = preview with { Text = preview.Text + "\nSELECT PrivateColumn" } }, diagnostics));
        // A short UTF-16 string can still exceed the protocol's UTF-8 limit.
        var oversized = new string('漢', 16_667);
        Assert.True(oversized.Length < IssueDiagnostics.MaxLogBytes);
        Assert.Equal(50_001, Encoding.UTF8.GetByteCount(oversized));
        Assert.False(diagnostics.IsReviewedPreview(preview with { Text = oversized }));
    }

    [Theory]
    [InlineData(65_536, true)]
    [InlineData(65_537, false)]
    public async Task EnforcesExactSerializedUtf8Cap(int size, bool canSend)
    {
        var report = PreparedReport() with { Message = "\"\\\n\t漢😀" };
        const string prefix = "漢\"\\";
        var overhead = report.Serialize(prefix, "0").Length;
        var token = prefix + new string('a', size - overhead);
        using var transport = Client(async (request, ct) =>
        {
            if (request.Method == HttpMethod.Get) return Challenge(token);
            Assert.Equal("application/json", request.Content!.Headers.ContentType!.ToString());
            var body = await request.Content.ReadAsByteArrayAsync(ct);
            Assert.Equal(size, body.Length);
            return Success();
        });
        var result = await new IssueIntake(transport).SubmitAsync(report, CancellationToken.None);

        Assert.Equal(canSend, result.Reported);
        Assert.Equal(canSend ? null : "body_too_large", result.Code);
    }

    [Fact]
    public async Task RejectsBodyThatOnlyExceedsTheCapAfterSolving()
    {
        var report = PreparedReport() with { Environment = new("1.2.3", "Windows") };
        var length = IssueReport.MaxBodyBytes - report.Serialize("", "0").Length;
        var token = new string('a', length);
        Assert.True((await IssueProof.SolveAsync(token, 8, CancellationToken.None)).Length > 1);
        using var transport = Client((request, _) =>
        {
            Assert.Equal(HttpMethod.Get, request.Method);
            return Task.FromResult(Challenge(token, 8));
        });
        var result = await new IssueIntake(transport).SubmitAsync(report, CancellationToken.None);
        Assert.Equal("body_too_large", result.Code);
    }

    [Fact]
    public async Task RetriesOneServerRejectedChallengeWithSameReport()
    {
        var calls = new List<string>();
        var report = PreparedReport();
        using var transport = Client(async (request, ct) =>
        {
            calls.Add($"{request.Method} {request.RequestUri!.AbsolutePath}");
            if (request.Method == HttpMethod.Get)
                return Challenge(calls.Count == 1 ? "rejected" : "fresh", 8);
            using var json = JsonDocument.Parse(await request.Content!.ReadAsByteArrayAsync(ct));
            var root = json.RootElement;
            Assert.Equal(ReportId, root.GetProperty("reportId").GetGuid());
            Assert.Equal(report.Message, root.GetProperty("message").GetString());
            var token = root.GetProperty("challengeToken").GetString();
            Assert.Equal(calls.Count == 2 ? "rejected" : "fresh", token);
            var nonce = root.GetProperty("challengeNonce").GetString();
            Assert.Equal(0, SHA256.HashData(Encoding.UTF8.GetBytes($"{token}:{nonce}"))[0]);
            return calls.Count == 2 ? Failure(400, "invalid_challenge") : Success(200);
        });

        Assert.True((await new IssueIntake(transport).SubmitAsync(report, CancellationToken.None)).Reported);
        Assert.Equal(["GET /v1/challenge", "POST /v1/reports", "GET /v1/challenge", "POST /v1/reports"], calls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PostsChallengeThatLooksExpiredToTheClientClock(bool hasServerDate)
    {
        var expiresAt = DateTimeOffset.UtcNow.AddMinutes(-6);
        var calls = new List<HttpMethod>();
        using var transport = Client(async (request, ct) =>
        {
            calls.Add(request.Method);
            if (request.Method == HttpMethod.Get)
            {
                var challenge = Challenge("opaque", expiresAt: expiresAt);
                if (hasServerDate) challenge.Headers.Date = expiresAt.AddMinutes(-5);
                return challenge;
            }
            using var json = JsonDocument.Parse(await request.Content!.ReadAsByteArrayAsync(ct));
            Assert.Equal("opaque", json.RootElement.GetProperty("challengeToken").GetString());
            return Success();
        });

        Assert.True((await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None)).Reported);
        Assert.Equal([HttpMethod.Get, HttpMethod.Post], calls);
    }

    [Fact]
    public async Task StopsAfterOneInvalidChallengeRetry()
    {
        var challenges = 0;
        var posts = 0;
        using var transport = Client((request, _) =>
        {
            if (request.Method == HttpMethod.Get) return Task.FromResult(Challenge($"token-{++challenges}"));
            posts++;
            return Task.FromResult(Failure(400, "invalid_challenge"));
        });
        var result = await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None);
        Assert.Equal("invalid_challenge", result.Code);
        Assert.Equal(2, challenges);
        Assert.Equal(2, posts);
    }

    [Theory]
    [InlineData(400, "invalid_report", null, null, null, "invalid_report")]
    [InlineData(400, "invalid_json", null, null, null, "invalid_report")]
    [InlineData(409, "report_pending", 19, 20, 19, "report_pending")]
    [InlineData(409, "report_id_conflict", null, null, null, "report_id_conflict")]
    [InlineData(413, "body_too_large", null, null, null, "body_too_large")]
    [InlineData(415, "unsupported_media_type", null, null, null, "unsupported_media_type")]
    [InlineData(429, "rate_limited", null, 12, 12, "rate_limited")]
    [InlineData(429, "duplicate_report", 3600, null, 3600, "duplicate_report")]
    [InlineData(502, "delivery_failed", null, null, 30, "delivery_failed")]
    [InlineData(503, "service_unavailable", null, null, null, "service_unavailable")]
    public async Task ReturnsKnownFailuresAndWaitsForExplicitRetry(int status, string code, int? header, int? json, int? delay, string expected)
    {
        var posts = 0;
        using var transport = Client((request, _) =>
        {
            if (request.Method == HttpMethod.Get) return Task.FromResult(Challenge("opaque"));
            posts++;
            var response = Failure(status, code, json);
            if (header is { } seconds) response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(seconds));
            return Task.FromResult(response);
        });

        var result = await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None);
        Assert.False(result.Reported);
        Assert.Equal(expected, result.Code);
        Assert.Equal((long?)delay, result.RetryAfterSeconds);
        Assert.Equal(1, posts);
    }

    [Fact]
    public async Task HonorsChallengeRateLimitFromAProxyWithoutTryingToPost()
    {
        using var transport = Client((request, _) =>
        {
            Assert.Equal(HttpMethod.Get, request.Method);
            var response = new HttpResponseMessage(HttpStatusCode.TooManyRequests) { Content = new StringContent("<html>slow down</html>") };
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(60));
            return Task.FromResult(response);
        });
        var result = await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None);
        Assert.Equal("rate_limited", result.Code);
        Assert.Equal(60L, result.RetryAfterSeconds);
    }

    [Fact]
    public async Task DoesNotLeakNetworkErrorDetails()
    {
        using var transport = Client((_, _) => throw new HttpRequestException("private proxy details"));
        var result = await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None);
        Assert.Equal("network_error", result.Code);
        Assert.DoesNotContain("private proxy", result.Message);
    }

    [Fact]
    public async Task DoesNotTreatMismatchedSuccessAsAReceipt()
    {
        using var transport = Client((request, _) => Task.FromResult(request.Method == HttpMethod.Get
            ? Challenge("opaque") : Json(new { ok = true, reportId = Guid.NewGuid() }, 201)));
        var result = await new IssueIntake(transport).SubmitAsync(PreparedReport(), CancellationToken.None);
        Assert.False(result.Reported);
        Assert.Equal("service_unavailable", result.Code);
    }

    private static IssueReport PreparedReport() =>
        IssueReport.Prepare(new(ReportId, "Summary", "Description", null, false, null), new("1.2.3", null));

    private static HttpResponseMessage Challenge(string token, int difficulty = 0, DateTimeOffset? expiresAt = null) =>
        Json(new { token, difficulty, expiresAt = expiresAt ?? DateTimeOffset.UtcNow.AddMinutes(5) });

    private static HttpResponseMessage Success(int status = 201) => Json(new { ok = true, reportId = ReportId, duplicate = status == 200 }, status);

    private static HttpResponseMessage Failure(int status, string code, int? delay = null) =>
        Json(new { ok = false, error = code, message = "upstream message", retryAfterSeconds = delay }, status);

    private static HttpResponseMessage Json(object body, int status = 200) =>
        new((HttpStatusCode)status) { Content = JsonContent.Create(body) };

    private static HttpClient Client(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) =>
        new(new StubHandler(send)) { BaseAddress = new Uri("https://issue-intake.example.test") };

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            send(request, cancellationToken);
    }
}
