namespace Exql;

internal static class IssueReportingEndpoints
{
    public static void AddIssueReporting(this IServiceCollection services, string? appVersion,
        Func<string?>? webViewVersion, Func<HttpMessageHandler>? issueIntakeHandler)
    {
        services.AddSingleton(new IssueDiagnostics(appVersion, webViewVersion));
        services.AddHttpClient<IssueIntake>(http =>
        {
            http.BaseAddress = new Uri("https://issue-intake.firefungames.workers.dev");
            http.Timeout = TimeSpan.FromSeconds(30);
            http.MaxResponseContentBufferSize = 65_536;
        }).ConfigurePrimaryHttpMessageHandler(issueIntakeHandler ?? (() => new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false
        }));
    }

    public static void MapIssueReporting(this WebApplication app)
    {
        var api = app.MapGroup("/api/issue-report");
        api.MapGet("/environment", (IssueDiagnostics diagnostics) => diagnostics.EnvironmentInfo);
        api.MapGet("/diagnostics", (IssueDiagnostics diagnostics) => diagnostics.Preview());
        api.MapPost("", async (IssueReportRequest input, IssueIntake intake, IssueDiagnostics diagnostics, CancellationToken ct) =>
        {
            // Expected intake outcomes are data. The local API still reports transport/host failures as HTTP errors.
            IssueReport report;
            try { report = IssueReport.Prepare(input, diagnostics); }
            catch (InputException error) { return new IssueResult(false, "invalid_report", error.Message); }
            return await intake.SubmitAsync(report, ct);
        });
    }
}
