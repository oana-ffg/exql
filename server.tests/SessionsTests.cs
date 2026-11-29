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

}
