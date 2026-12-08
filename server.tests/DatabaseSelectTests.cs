using Exql;
using Microsoft.Data.SqlClient;
using Xunit;

namespace Exql.Server.Tests;

public sealed class DatabaseSelectTests
{
    private static readonly List<Column> Columns =
    [
        new("Id", "int", false, PrimaryKey: true, Editable: true),
        new("Status", "nvarchar", false, Editable: true),
        new("Priority", "int", false, Editable: true),
    ];
    private static readonly List<Filter> Filters = [new("Status", "=", "Open"), new("Priority", "=", "1")];
    private static TableRequest Request(List<Filter>? filters = null, string match = "all") =>
        new("dbo", "WorkItems", filters ?? [], match, Offset: 200, Limit: 200);
    private static SqlCommand Select(TableRequest request, bool paginate) =>
        Database.Select(new SqlConnection(), request, Columns, paginate);

    [Fact]
    public void ExportSelectsOnlyTheRows()
    {
        using var command = Select(Request(Filters), paginate: false);
        Assert.Equal("SELECT [Id],[Status],[Priority] FROM [dbo].[WorkItems] WHERE [Status] = CONVERT(nvarchar(max), @p0) AND [Priority] = CONVERT(int, @p1) ORDER BY [Id]",
            command.CommandText);
        Assert.Equal(["@p0", "@p1"], command.Parameters.Cast<SqlParameter>().Select(p => p.ParameterName));
    }

    [Fact]
    public void PageSelectsOnlyTheRows()
    {
        using var command = Select(Request(Filters), paginate: true);
        Assert.Equal("SELECT [Id],[Status],[Priority] FROM [dbo].[WorkItems] WHERE [Status] = CONVERT(nvarchar(max), @p0) AND [Priority] = CONVERT(int, @p1)"
            + " ORDER BY [Id] OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY", command.CommandText);
        Assert.Equal(["@p0", "@p1", "@offset", "@limit"], command.Parameters.Cast<SqlParameter>().Select(p => p.ParameterName));
        Assert.Equal(200, command.Parameters["@offset"].Value);
        Assert.Equal(201, command.Parameters["@limit"].Value);
    }

    private static SqlCommand? Count(TableRequest request, bool needMatching, bool needTable) =>
        Database.CountCommand(new SqlConnection(), request, Columns, needMatching, needTable);

    [Fact]
    public void KnownCountsNeedNoCommand() => Assert.Null(Count(Request(Filters), needMatching: false, needTable: false));

    [Fact]
    public void UnfilteredCountCountsTheTableOnce()
    {
        using var command = Count(Request(), needMatching: true, needTable: true)!;
        Assert.Equal("SELECT COUNT_BIG(*) FROM [dbo].[WorkItems]", command.CommandText);
        Assert.Empty(command.Parameters);
        Assert.Equal(Database.CountTimeoutSeconds, command.CommandTimeout);
    }

    [Fact]
    public void FilteredCountWithAKnownMatchingCountCountsOnlyTheTable()
    {
        using var command = Count(Request(Filters), needMatching: false, needTable: true)!;
        Assert.Equal("SELECT COUNT_BIG(*) FROM [dbo].[WorkItems]", command.CommandText);
        Assert.Empty(command.Parameters);
        Assert.Equal(Database.CountTimeoutSeconds, command.CommandTimeout);
    }

    [Theory]
    [InlineData("all", " AND ")]
    [InlineData("any", " OR ")]
    public void FilteredCountCountsMatchingRowsAndThenTheWholeTable(string match, string separator)
    {
        using var command = Count(Request(Filters, match), needMatching: true, needTable: true)!;
        var where = $" WHERE [Status] = CONVERT(nvarchar(max), @p0){separator}[Priority] = CONVERT(int, @p1)";
        Assert.Equal($"SELECT COUNT_BIG(*) FROM [dbo].[WorkItems]{where}; SELECT COUNT_BIG(*) FROM [dbo].[WorkItems]", command.CommandText);
        Assert.Equal(["@p0", "@p1"], command.Parameters.Cast<SqlParameter>().Select(p => p.ParameterName));
        Assert.Equal("Open", command.Parameters["@p0"].Value);
        Assert.Equal("1", command.Parameters["@p1"].Value);
        Assert.Equal(Database.CountTimeoutSeconds, command.CommandTimeout);
    }
}
