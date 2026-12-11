using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using Exql;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Exql.Server.Tests;

public sealed class ExqlHostTests : IDisposable
{
    private readonly string dataDirectory = Path.Combine(Path.GetTempPath(), "exql-host-" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(dataDirectory))
            Directory.Delete(dataDirectory, true);
    }

    [Fact]
    public async Task StandaloneHostListensOnTheRequestedPort()
    {
        var port = FreePort();
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()],
            issueIntakeHandler: () => new StubIssueIntakeHandler());

        await host.StartAsync();

        Assert.Equal([$"http://127.0.0.1:{port}"], host.Urls);
        await host.StopAsync();
    }

    [Fact]
    public async Task DesktopHostIgnoresTheDevHostPort()
    {
        using var occupied = new TcpListener(IPAddress.Loopback, 0);
        occupied.Start();
        var port = ((IPEndPoint)occupied.LocalEndpoint).Port;
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()],
            desktop: true, "token", issueIntakeHandler: () => new StubIssueIntakeHandler());

        await host.StartAsync();

        Assert.DoesNotContain($"http://127.0.0.1:{port}", host.Urls);
        await host.StopAsync();
    }

    [Fact]
    public void InvalidPortFailsInsteadOfFallingBackToTheDefault()
    {
        Assert.Throws<InvalidOperationException>(() => ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", "not-a-port"],
            issueIntakeHandler: () => new StubIssueIntakeHandler()));
    }

    [Fact]
    public async Task ARetiredSessionsResultsAreDeletedEvenIfTheConnectThatRetiredItIsAbandoned()
    {
        var path = Path.Combine(Path.GetTempPath(), $"exql-test-{Guid.NewGuid():N}.jsonl");
        try
        {
            var port = FreePort();
            await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()],
                issueIntakeHandler: () => new StubIssueIntakeHandler());
            await host.StartAsync();
            var sessions = host.Services.GetRequiredService<Sessions>();
            await sessions.Claim("first");
            var id = sessions.Add("busy", "first");
            var session = sessions.Get(id);
            await File.WriteAllTextAsync(path, "[]\n");
            session.Results.Add("result", new(path, [], 0, []));
            await session.Gate.WaitAsync();
            try
            {
                // A reload from a second page retires the busy session, then its connect request goes away.
                using var client = new HttpClient { BaseAddress = new($"http://127.0.0.1:{port}") };
                using var request = new HttpRequestMessage(HttpMethod.Post, "/api/connect")
                {
                    Content = JsonContent.Create(new { server = "", database = "", authentication = "windows" }),
                };
                request.Headers.Add("X-Exql-Client", "1");
                request.Headers.Add("X-Exql-Page", "second");
                using var abandon = new CancellationTokenSource();
                var connect = client.SendAsync(request, abandon.Token);
                await Until(() => Retired(sessions, id));
                abandon.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => connect);
                Assert.True(File.Exists(path), "The operation in progress may still be reading its results.");
            }
            finally { session.Gate.Release(); }

            await Until(() => !File.Exists(path));
            await host.StopAsync();
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public async Task IssueDiagnosticsAreProtectedAndNeverIncludeRequestValues()
    {
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory], desktop: true, "test-token",
            appVersion: "v1.2.3", webViewVersion: () => @"C:\Users\SensitiveAccount\WebView2",
            issueIntakeHandler: () => new StubIssueIntakeHandler());
        await host.StartAsync();
        using var client = new HttpClient { BaseAddress = new(host.Urls.Single()) };
        client.DefaultRequestHeaders.Add("X-Exql-Client", "1");
        using var unauthorized = await client.GetAsync("/api/issue-report/diagnostics");
        Assert.Equal(HttpStatusCode.Forbidden, unauthorized.StatusCode);

        client.DefaultRequestHeaders.Add("X-Exql-Token", "test-token");
        var environment = await client.GetFromJsonAsync<IssueEnvironment>("/api/issue-report/environment");
        Assert.Equal("1.2.3", environment!.AppVersion);
        using var query = await client.PostAsJsonAsync("/api/sessions/SensitiveServer/query",
            new { sql = "SELECT SensitiveField FROM SensitiveDatabase.Table", timeoutSeconds = 1 });
        Assert.False(query.IsSuccessStatusCode);
        var preview = await client.GetFromJsonAsync<DiagnosticPreview>("/api/issue-report/diagnostics");
        Assert.Contains("ExQL version: 1.2.3", preview!.Text);
        Assert.Contains("RunQuery: InvalidInput", preview.Text);
        Assert.DoesNotContain("Sensitive", preview.Text);
        Assert.DoesNotContain("SELECT", preview.Text);
        Assert.DoesNotContain("WebView2", preview.Text);

        using var invalid = await client.PostAsJsonAsync("/api/issue-report",
            new IssueReportRequest(Guid.NewGuid(), null, "Description", null, true, preview with { Text = "Sensitive" }));
        Assert.Equal("invalid_report", (await invalid.Content.ReadFromJsonAsync<IssueResult>())!.Code);

        using var valid = await client.PostAsJsonAsync("/api/issue-report",
            new IssueReportRequest(Guid.NewGuid(), null, "Description", null, true, preview));
        var result = await valid.Content.ReadFromJsonAsync<IssueResult>();
        Assert.Equal("rate_limited", result!.Code);
        Assert.Equal(321, result.RetryAfterSeconds);
        await host.StopAsync();
    }

    [Theory]
    [InlineData(false, "http://127.0.0.1:9/v1/challenge")]
    [InlineData(true, "https://issue-intake.firefungames.workers.dev/v1/challenge")]
    public async Task OnlyTheDevelopmentHostSendsReportsToAConfiguredIntake(bool desktop, string expected)
    {
        var intake = new StubIssueIntakeHandler();
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", FreePort().ToString(),
                "--IssueIntakeUrl", "http://127.0.0.1:9"],
            desktop, "test-token", issueIntakeHandler: () => intake);
        await host.StartAsync();
        using var client = new HttpClient { BaseAddress = new(host.Urls.Single()) };
        client.DefaultRequestHeaders.Add("X-Exql-Client", "1");
        client.DefaultRequestHeaders.Add("X-Exql-Token", "test-token");

        using var response = await client.PostAsJsonAsync("/api/issue-report",
            new IssueReportRequest(Guid.NewGuid(), null, "Description", null, false, null));

        Assert.Equal("rate_limited", (await response.Content.ReadFromJsonAsync<IssueResult>())!.Code);
        Assert.Equal([new Uri(expected)], intake.Requests);
        await host.StopAsync();
    }

    private sealed class StubIssueIntakeHandler : HttpMessageHandler
    {
        public List<Uri> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(request.RequestUri!);
            Assert.Equal(HttpMethod.Get, request.Method);
            Assert.Equal("/v1/challenge", request.RequestUri!.AbsolutePath);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.TooManyRequests)
            {
                Content = JsonContent.Create(new { error = "rate_limited", retryAfterSeconds = 321 })
            });
        }
    }

    private static bool Retired(Sessions sessions, string id)
    {
        try { sessions.Get(id); return false; }
        catch (InputException error) when (error.Status == 404) { return true; }
    }

    private static async Task Until(Func<bool> condition)
    {
        for (var attempt = 0; !condition(); attempt++)
        {
            if (attempt == 100) throw new TimeoutException("The expected state was not reached within 5 seconds.");
            await Task.Delay(50);
        }
    }

    private static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }
}
