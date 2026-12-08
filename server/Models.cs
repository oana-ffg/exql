using System.Text.Json.Serialization;

namespace Exql;

public sealed record ConnectionRequest(string Server, string Database, string Authentication,
    string? Username, string? Password, bool TrustServerCertificate = false, bool Encrypt = true, string? ConnectionString = null);
public sealed record TableId(string Schema, string Name, string Kind);
public sealed record Column(string Name, string Type, bool Nullable, bool PrimaryKey = false, bool Editable = false, bool Generated = false,
    [property: JsonIgnore] string? Collation = null);
public sealed record Filter(string Column, string Operator, string? Value);
public sealed record TableRequest(string Schema, string Table, List<Filter> Filters, string Match = "all",
    string? Sort = null, bool Descending = false, int Offset = 0, int Limit = 200);
public sealed record ForeignKeyColumn(string Column, string ReferencedColumn);
public sealed record ForeignKey(string ReferencedSchema, string ReferencedTable, List<ForeignKeyColumn> Columns);
// Total counts the rows the view matches; TableTotal counts the whole table or view, and only table pages have it.
public sealed record GridResult(List<Column> Columns, List<string?[]> Rows, bool HasMore, long? Total = null, long? TableTotal = null,
    List<ForeignKey>? ForeignKeys = null, bool CountTimedOut = false);
public sealed record StructureRequest(string Schema, string Table);
public sealed record ExtendedProperty(string Name, string? Value);
public sealed record StructureColumn(string Name, string Type, bool Nullable, bool PrimaryKey, string? Identity, string? Default,
    string? Computed, string? Collation, List<ExtendedProperty> Properties);
public sealed record TableStructure(List<StructureColumn> Columns, List<ExtendedProperty> Properties);
public sealed record CellChange(string Column, string? Value);
public sealed record RowChange(Dictionary<string, string?> Original, List<CellChange> Changes);
public sealed record EditRequest(string Schema, string Table, List<RowChange> Rows);
public sealed record QueryRequest(string Sql, int? TimeoutSeconds = null);
public sealed record QueryResult(string Id, List<Column> Columns, long RowCount, GridResult Page);
public sealed record QueryResponse(List<QueryResult> Results, long RecordsAffected, List<string> Messages, string? Error);
public sealed record ExportRequest(TableRequest? Table, string? ResultId, string Format);
public sealed class InputException(string message, int status = 400, Exception? innerException = null) : Exception(message, innerException)
{
    public int Status { get; } = status;
}
