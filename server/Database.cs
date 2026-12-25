using System.Data;
using Microsoft.Data.SqlClient;

namespace Exql;

public static class Database
{
    public static string Quote(string identifier) => "[" + identifier.Replace("]", "]]") + "]";
    public static string Name(string schema, string table) => $"{Quote(schema)}.{Quote(table)}";
    private static readonly HashSet<string> EditableTypes = ["bigint", "int", "smallint", "tinyint", "decimal", "numeric", "money", "smallmoney", "float", "real", "bit", "char", "varchar", "nchar", "nvarchar", "date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time", "uniqueidentifier", "binary", "varbinary"];

    public static async Task<SqlConnection> Open(DatabaseSession session, CancellationToken ct)
    {
        var connection = new SqlConnection(session.ConnectionString);
        try { await connection.OpenAsync(ct); return connection; }
        catch { await connection.DisposeAsync(); throw; }
    }
    public static async Task<List<TableId>> Catalog(SqlConnection connection, CancellationToken ct)
    {
        await using var command = new SqlCommand("SELECT s.name, o.name, o.type FROM sys.objects o JOIN sys.schemas s ON s.schema_id=o.schema_id WHERE o.type IN ('U','V') AND o.is_ms_shipped=0 ORDER BY s.name,o.name", connection);
        await using var reader = await command.ExecuteReaderAsync(ct);
        List<TableId> tables = [];
        while (await reader.ReadAsync(ct)) tables.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2).Trim() == "V" ? "view" : "table"));
        return tables;
    }
    public static async Task<List<Column>> Columns(SqlConnection connection, string schema, string table, CancellationToken ct, SqlTransaction? transaction = null)
    {
        const string sql = """
            SELECT c.name, TYPE_NAME(c.system_type_id), c.is_nullable,
              CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic
                ON ic.object_id=i.object_id AND ic.index_id=i.index_id
                WHERE i.object_id=c.object_id AND i.is_primary_key=1 AND ic.column_id=c.column_id) THEN 1 ELSE 0 END AS bit),
              CAST(CASE WHEN c.is_identity=1 OR c.is_computed=1 OR c.generated_always_type<>0 OR o.type='V' THEN 0 ELSE 1 END AS bit),
              CAST(CASE WHEN c.is_identity=1 OR c.is_computed=1 OR c.generated_always_type<>0 OR c.system_type_id=189 THEN 1 ELSE 0 END AS bit),
              c.collation_name,
              -- Every CLR type has system_type_id 240, which no system type row describes, so TYPE_NAME is NULL.
              -- vector has varbinary's system_type_id, so it is found by its own name.
              CAST(CASE WHEN c.system_type_id=240 THEN 1 ELSE 0 END AS bit), t.name, SCHEMA_NAME(t.schema_id),
              ISNULL(t.is_user_defined, CAST(1 AS bit))
            FROM sys.columns c JOIN sys.objects o ON o.object_id=c.object_id JOIN sys.schemas s ON s.schema_id=o.schema_id
            -- A login may see a table but not a user-defined type it uses; built-in types are always visible.
            LEFT JOIN sys.types t ON t.user_type_id=c.user_type_id
            WHERE s.name=@schema AND o.name=@table AND o.type IN ('U','V') ORDER BY c.column_id
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.AddWithValue("@schema", schema);
        command.Parameters.AddWithValue("@table", table);
        await using var reader = await command.ExecuteReaderAsync(ct);
        List<Column> columns = [];
        while (await reader.ReadAsync(ct))
        {
            string? Text(int index) => reader.IsDBNull(index) ? null : reader.GetString(index);
            var userDefined = reader.GetBoolean(10);
            var type = reader.GetBoolean(7) ? Structure.AssemblyTypeName(Text(8), Text(9), userDefined)
                : Text(8) == "vector" && !userDefined ? "vector" : reader.GetString(1);
            columns.Add(new(reader.GetString(0), type, reader.GetBoolean(2), reader.GetBoolean(3), reader.GetBoolean(4) && EditableTypes.Contains(type), reader.GetBoolean(5), Text(6)));
        }
        if (columns.Count == 0) throw new InputException("Table or view was not found, or is not accessible.", 404);
        // A save finds its row by comparing every key column with the loaded text, which must convert back exactly.
        if (!columns.Any(c => c.PrimaryKey) || columns.Any(c => c.PrimaryKey && !EditableTypes.Contains(c.Type) && c.Type != "timestamp"))
            return columns.Select(c => c with { Editable = false }).ToList();
        return columns;
    }

    public static async Task<List<ForeignKey>> ForeignKeys(SqlConnection connection, string schema, string table, CancellationToken ct)
    {
        const string sql = """
            SELECT fk.object_id, rs.name, rt.name, pc.name, rc.name
            FROM sys.foreign_keys fk
            JOIN sys.objects pt ON pt.object_id=fk.parent_object_id
            JOIN sys.schemas ps ON ps.schema_id=pt.schema_id
            JOIN sys.objects rt ON rt.object_id=fk.referenced_object_id
            JOIN sys.schemas rs ON rs.schema_id=rt.schema_id
            JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id=fk.object_id
            JOIN sys.columns pc ON pc.object_id=fkc.parent_object_id AND pc.column_id=fkc.parent_column_id
            JOIN sys.columns rc ON rc.object_id=fkc.referenced_object_id AND rc.column_id=fkc.referenced_column_id
            WHERE ps.name=@schema AND pt.name=@table
              -- A sql_variant value loses its base type as text, so a filter could not find its row.
              AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns v
                JOIN sys.columns vc ON vc.object_id=v.parent_object_id AND vc.column_id=v.parent_column_id
                WHERE v.constraint_object_id=fk.object_id AND vc.system_type_id=98)
            ORDER BY rs.name, rt.name, fk.object_id, fkc.constraint_column_id
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.AddWithValue("@schema", schema);
        command.Parameters.AddWithValue("@table", table);
        await using var reader = await command.ExecuteReaderAsync(ct);
        List<ForeignKey> keys = [];
        int? current = null;
        while (await reader.ReadAsync(ct))
        {
            var id = reader.GetInt32(0);
            if (id != current)
            {
                keys.Add(new(reader.GetString(1), reader.GetString(2), []));
                current = id;
            }
            keys[^1].Columns.Add(new(reader.GetString(3), reader.GetString(4)));
        }
        // SQL Server allows duplicate constraints; they lead to the same rows.
        return keys.DistinctBy(key => (key.ReferencedSchema, key.ReferencedTable, string.Join('\0', key.Columns))).ToList();
    }

    public static string Parameter(SqlCommand command, Column column, string? value)
    {
        var name = "@p" + command.Parameters.Count;
        command.Parameters.Add(name, SqlDbType.NVarChar, -1).Value = (object?)value ?? DBNull.Value;
        // Types are trusted system metadata, never user-supplied SQL. Conversion happens on the parameter,
        // preserving both exact numeric values and usable indexes on the column. Converting under the
        // column's collation (also system metadata) keeps characters the database default cannot encode.
        var type = column.Type switch
        {
            "decimal" or "numeric" => null, // SQL implicit conversion uses the column's exact precision/scale.
            "binary" or "varbinary" or "timestamp" or "rowversion" => "varbinary(max)",
            "varchar" or "char" or "text" => "varchar(max)",
            "nvarchar" or "nchar" or "ntext" => "nvarchar(max)",
            "datetime2" => "datetime2(7)",
            "datetimeoffset" => "datetimeoffset(7)",
            "time" => "time(7)",
            _ when EditableTypes.Contains(column.Type) => column.Type,
            _ => null,
        };
        if (column.Type == "bit" && value is not null)
        {
            if (value is not ("true" or "false" or "1" or "0")) throw new InputException("Bit values must be true, false, 1, or 0.");
            command.Parameters[name].Value = value is "true" or "1" ? "1" : "0";
        }
        var collated = type == "varchar(max)" && column.Collation is { } collation ? $"{name} COLLATE {collation}" : name;
        return type is null ? name : $"CONVERT({type}, {collated}{(type == "varbinary(max)" ? ", 1" : "")})";
    }

    internal const int CountTimeoutSeconds = 15;
    private const int SqlClientTimeoutNumber = -2;

    // Validates the filters and adds their parameters to the command; returns "" when there are none.
    private static string BuildWhere(SqlCommand command, TableRequest request, List<Column> columns)
    {
        if (request.Filters.Count > 30 || request.Match is not ("all" or "any")) throw new InputException("Invalid filters.");
        List<string> predicates = [];
        foreach (var filter in request.Filters)
        {
            var column = columns.Find(c => c.Name == filter.Column) ?? throw new InputException("Unknown filter column.");
            var name = Quote(column.Name);
            if (filter.Operator is "is null" or "is not null") { predicates.Add($"{name} {filter.Operator}"); continue; }
            var value = filter.Value ?? throw new InputException("A filter value is required; use IS NULL for nulls.");
            if (filter.Operator is "contains" or "starts with")
            {
                if (column.Type is not ("char" or "varchar" or "nchar" or "nvarchar" or "text" or "ntext")) throw new InputException("Text filters require a text column.");
                var escaped = value.Replace("~", "~~").Replace("%", "~%").Replace("_", "~_").Replace("[", "~[");
                predicates.Add($"{name} LIKE {Parameter(command, column, (filter.Operator == "contains" ? "%" : "") + escaped + "%")} ESCAPE '~'");
            }
            else
            {
                if (filter.Operator is not ("=" or "<>" or ">" or ">=" or "<" or "<=")) throw new InputException("Unknown filter operator.");
                predicates.Add($"{name} {filter.Operator} {Parameter(command, column, value)}");
            }
        }
        return predicates.Count > 0 ? " WHERE " + string.Join(request.Match == "all" ? " AND " : " OR ", predicates) : "";
    }
    public static SqlCommand Select(SqlConnection connection, TableRequest request, List<Column> columns, bool paginate)
    {
        if (request.Offset < 0 || request.Limit is < 1 or > 500) throw new InputException("Page size must be between 1 and 500.");
        var command = new SqlCommand { Connection = connection, CommandTimeout = 120 };
        var where = BuildWhere(command, request, columns);
        var order = new List<string>();
        if (request.Sort is not null)
        {
            if (!columns.Any(c => c.Name == request.Sort)) throw new InputException("Unknown sort column.");
            order.Add(Quote(request.Sort) + (request.Descending ? " DESC" : " ASC"));
        }
        order.AddRange(columns.Where(c => c.PrimaryKey && c.Name != request.Sort).Select(c => Quote(c.Name)));
        command.CommandText = $"SELECT {string.Join(",", columns.Select(c => Quote(c.Name)))} FROM {Name(request.Schema, request.Table)}{where}";
        if (paginate || order.Count > 0) command.CommandText += " ORDER BY " + (order.Count > 0 ? string.Join(",", order) : "(SELECT NULL)");
        if (paginate)
        {
            command.CommandText += " OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY";
            command.Parameters.AddWithValue("@offset", request.Offset);
            command.Parameters.AddWithValue("@limit", request.Limit + 1);
        }
        return command;
    }
    // Counts the rows the filters match (needMatching) and the whole table or view (needTable). Without filters
    // they are the same count, so one statement answers both; COUNT_BIG also counts past int's range.
    internal static SqlCommand? CountCommand(SqlConnection connection, TableRequest request, List<Column> columns, bool needMatching, bool needTable)
    {
        if (!needMatching && !needTable) return null;
        var command = new SqlCommand { Connection = connection, CommandTimeout = CountTimeoutSeconds };
        var source = Name(request.Schema, request.Table);
        if (needMatching && request.Filters.Count > 0)
        {
            command.CommandText = $"SELECT COUNT_BIG(*) FROM {source}{BuildWhere(command, request, columns)}";
            if (needTable) command.CommandText += $"; SELECT COUNT_BIG(*) FROM {source}";
        }
        else command.CommandText = $"SELECT COUNT_BIG(*) FROM {source}";
        return command;
    }
    public static async Task<GridResult> Page(SqlConnection connection, TableRequest request, CancellationToken ct)
    {
        var columns = await Columns(connection, request.Schema, request.Table, ct);
        var foreignKeys = await ForeignKeys(connection, request.Schema, request.Table, ct);
        List<string?[]> rows = [];
        await using (var command = Select(connection, request, columns, true))
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            var metadata = SqlValues.Describe(reader);
            while (await reader.ReadAsync(ct)) rows.Add(SqlValues.ReadRow(reader, metadata));
        }
        var more = rows.Count > request.Limit;
        if (more) rows.RemoveAt(rows.Count - 1);
        // A first page that holds every row already knows the matching count, and without filters the table's too.
        long? total = request.Offset == 0 && !more ? rows.Count : null;
        long? tableTotal = request.Filters.Count == 0 ? total : null;
        var needMatching = total is null;
        var needTable = tableTotal is null;
        var countTimedOut = false;
        // Counts run as separate statements under the connection's default isolation level, so live
        // concurrent writes can briefly disagree between the page and counts until the next refresh.
        await using (var countCommand = CountCommand(connection, request, columns, needMatching, needTable))
        {
            if (countCommand is not null)
            {
                try
                {
                    await using var reader = await countCommand.ExecuteReaderAsync(ct);
                    if (needMatching)
                    {
                        total = await ReadCount(reader, advance: false, ct);
                        if (request.Filters.Count == 0) tableTotal = total;
                        else tableTotal = await ReadCount(reader, advance: true, ct);
                    }
                    else tableTotal = await ReadCount(reader, advance: false, ct);
                }
                // A slow count must not cost the user the page they already loaded; the grid shows the count is unavailable.
                catch (SqlException error) when (error.Number == SqlClientTimeoutNumber && !ct.IsCancellationRequested)
                {
                    countTimedOut = true;
                }
            }
        }
        return new(columns, rows, more, total, tableTotal, foreignKeys, countTimedOut);
    }
    private static async Task<long> ReadCount(SqlDataReader reader, bool advance, CancellationToken ct)
    {
        if ((advance && !await reader.NextResultAsync(ct)) || !await reader.ReadAsync(ct)) throw new InvalidOperationException("A table page is missing its row count.");
        return reader.GetInt64(0);
    }

    public static async Task Edit(SqlConnection connection, EditRequest request, CancellationToken ct)
    {
        if (request.Rows.Count is < 1 or > 500) throw new InputException("Save between 1 and 500 rows at a time.");
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(ct);
        var columns = await Columns(connection, request.Schema, request.Table, ct, transaction);
        var keys = columns.Where(c => c.PrimaryKey).ToList();
        if (keys.Count == 0) throw new InputException("Editing requires a primary key to identify rows safely.");
        foreach (var row in request.Rows)
        {
            if (row.Changes.Count == 0 || row.Changes.Select(c => c.Column).Distinct().Count() != row.Changes.Count) throw new InputException("Invalid cell changes.");
            await using var command = new SqlCommand { Connection = connection, Transaction = transaction };
            List<string> assignments = [];
            foreach (var change in row.Changes)
            {
                var column = columns.Find(c => c.Name == change.Column && c.Editable) ?? throw new InputException("This column is read-only.");
                if (change.Value is null && !column.Nullable) throw new InputException($"{column.Name} does not accept NULL.");
                assignments.Add($"{Quote(column.Name)}={Parameter(command, column, change.Value)}");
            }
            // Compare the original editable fields (and rowversion if present) to reject stale writes.
            var compare = columns.Where(c => c.PrimaryKey || c.Editable || c.Type is "timestamp" or "rowversion").ToList();
            List<string> predicates = [];
            foreach (var column in compare)
            {
                if (!row.Original.TryGetValue(column.Name, out var value)) throw new InputException("Original row is incomplete. Refresh the table.");
                var name = Quote(column.Name);
                if (value is null) predicates.Add($"{name} IS NULL");
                else
                {
                    var parameter = Parameter(command, column, value);
                    // Binary comparison also detects casing/trailing-space changes under insensitive collations.
                    predicates.Add(column.Type is "char" or "varchar" or "nchar" or "nvarchar"
                        ? $"CONVERT(varbinary(max), {name})=CONVERT(varbinary(max), {parameter})"
                        : $"{name}={parameter}");
                }
            }
            // An output parameter, because a trigger's result set would come before a selected count.
            var affected = command.Parameters.Add("@affected", SqlDbType.Int);
            affected.Direction = ParameterDirection.Output;
            command.CommandText = $"UPDATE {Name(request.Schema, request.Table)} SET {string.Join(",", assignments)} WHERE {string.Join(" AND ", predicates)}; SET @affected=@@ROWCOUNT;";
            await command.ExecuteNonQueryAsync(ct);
            if ((int)affected.Value != 1) throw new InputException("A row changed or was deleted since you loaded it. No edits were saved. Refresh and try again.", 409);
        }
        await transaction.CommitAsync(ct);
    }
}
