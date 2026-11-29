using Exql;
using Xunit;

namespace Exql.Server.Tests;

public sealed class SessionsTests
{
    private readonly Sessions sessions = new();

    [Fact]
    public async Task ANewPageRetiresEarlierPagesButNotUnownedSessions()
    {
        await sessions.Claim("first");
        var old = sessions.Add("old", "first");
        var unowned = sessions.Add("unowned");

        await sessions.Claim("second");
        var current = sessions.Add("current", "second");

        Assert.Equal(404, Assert.Throws<InputException>(() => sessions.Get(old)).Status);
        Assert.Equal("unowned", sessions.Get(unowned).ConnectionString);
        Assert.Equal("current", sessions.Get(current).ConnectionString);
    }

    [Fact]
    public async Task ClaimingAgainKeepsThatPagesSessions()
    {
        await sessions.Claim("first");
        var kept = sessions.Add("kept", "first");

        await sessions.Claim("first");

        Assert.Equal("kept", sessions.Get(kept).ConnectionString);
    }

    [Fact]
    public async Task AConnectFinishingAfterItsPageWasReplacedIsRefused()
    {
        await sessions.Claim("first");
        await sessions.Claim("second");

        Assert.Throws<InputException>(() => sessions.Add("late", "first"));

        for (var index = 0; index < 20; index++) sessions.Add($"current {index}", "second");
    }

    [Fact]
    public async Task EarlierPagesDoNotCountTowardsTheSessionLimit()
    {
        await sessions.Claim("first");
        for (var index = 0; index < 20; index++) sessions.Add($"old {index}", "first");
        Assert.Contains("Disconnect", Assert.Throws<InputException>(() => sessions.Add("over", "first")).Message);

        await sessions.Claim("second");

        for (var index = 0; index < 20; index++) sessions.Add($"current {index}", "second");
    }

    [Fact]
    public async Task RetiringWaitsForAnOperationInProgress()
    {
        await sessions.Claim("first");
        var session = sessions.Get(sessions.Add("busy", "first"));
        await session.Gate.WaitAsync();

        var claim = sessions.Claim("second");
        await Task.Delay(50);
        Assert.False(claim.IsCompleted);

        session.Gate.Release();
        await claim;
    }


    [Fact]
    public void ClearingResultsDeletesEveryFileItCanAndReportsTheRest()
    {
        var (blocked, file) = (Directory.CreateTempSubdirectory("exql-test-").FullName, Path.GetTempFileName());
        try
        {
            var session = new DatabaseSession("session");
            // File.Delete cannot delete a directory, on any platform.
            session.Results.Add("blocked", new(blocked, [], 0, []));
            session.Results.Add("file", new(file, [], 0, []));

            Assert.Single(Assert.Throws<AggregateException>(session.ClearResults).InnerExceptions);
            Assert.False(File.Exists(file));
            Assert.Empty(session.Results);
        }
        finally
        {
            Directory.Delete(blocked);
            File.Delete(file);
        }
    }

    [Fact]
    public async Task RetiringDisposesEverySessionBeforeReportingFailures()
    {
        List<string> blocked = [], files = [];
        try
        {
            await sessions.Claim("first");
            List<string> ids = [sessions.Add("one", "first"), sessions.Add("two", "first")];
            foreach (var id in ids)
            {
                // Each session fails first, whichever order they are retired in.
                blocked.Add(Directory.CreateTempSubdirectory("exql-test-").FullName);
                files.Add(Path.GetTempFileName());
                sessions.Get(id).Results.Add("blocked", new(blocked[^1], [], 0, []));
                sessions.Get(id).Results.Add("file", new(files[^1], [], 0, []));
            }

            Assert.Equal(2, (await Assert.ThrowsAsync<AggregateException>(() => sessions.Claim("second"))).InnerExceptions.Count);
            Assert.All(files, file => Assert.False(File.Exists(file)));
            Assert.All(ids, id => Assert.Throws<InputException>(() => sessions.Get(id)));
        }
        finally
        {
            blocked.ForEach(Directory.Delete);
            files.ForEach(File.Delete);
        }
    }
}
