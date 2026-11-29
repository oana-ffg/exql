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
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()]);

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
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()], desktop: true, "token");

        await host.StartAsync();

        Assert.DoesNotContain($"http://127.0.0.1:{port}", host.Urls);
        await host.StopAsync();
    }

    [Fact]
    public void InvalidPortFailsInsteadOfFallingBackToTheDefault()
    {
        Assert.Throws<InvalidOperationException>(() => ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", "not-a-port"]));
    }

    [Fact]
    public async Task ARetiredSessionsResultsAreDeletedEvenIfTheConnectThatRetiredItIsAbandoned()
    {
        var port = FreePort();
        await using var host = ExqlHost.Build(["--DataDirectory", dataDirectory, "--DevHostPort", port.ToString()]);
        await host.StartAsync();
        var sessions = host.Services.GetRequiredService<Sessions>();
        await sessions.Claim("first");
        var session = sessions.Get(sessions.Add("busy", "first"));
        var path = Path.Combine(Path.GetTempPath(), $"exql-test-{Guid.NewGuid():N}.jsonl");
        await File.WriteAllTextAsync(path, "[]\n");
        session.Results.Add("result", new(path, [], 0, []));
        await session.Gate.WaitAsync();
        try
        {
            // A reload from a second page retires the busy session, then its connect request goes away.
            using var client = new HttpClient { BaseAddress = new($"http://127.0.0.1:{port}") };
            using var connect = new HttpRequestMessage(HttpMethod.Post, "/api/connect")
            {
                Content = JsonContent.Create(new { server = "", database = "", authentication = "windows" }),
            };
            connect.Headers.Add("X-Exql-Client", "1");
            connect.Headers.Add("X-Exql-Page", "second");
            using var abandon = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.SendAsync(connect, abandon.Token));
            await Task.Delay(300);
            Assert.True(File.Exists(path), "The operation in progress may still be reading its results.");
        }
        finally { session.Gate.Release(); }

        for (var attempt = 0; attempt < 50 && File.Exists(path); attempt++) await Task.Delay(100);
        Assert.False(File.Exists(path), "Nothing else owns the retired session, so its results must be deleted.");
        await host.StopAsync();
    }

    private static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }
}
