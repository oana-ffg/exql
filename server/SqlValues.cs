using System.Globalization;
using System.Text.Json;
using System.Data.SqlTypes;
using Microsoft.Data.SqlClient;

namespace Exql;

public static class SqlValues
{
    private static readonly HashSet<string> NumericTypes = ["bigint", "int", "smallint", "tinyint", "decimal", "numeric", "money", "smallmoney", "float", "real"];
    internal readonly record struct ColumnMetadata(bool IsClr, string Type);

    // Column metadata is constant for a result set; reading GetColumnSchema() per cell would
    // reallocate the schema collection for every column on every row.
    internal static ColumnMetadata[] Describe(SqlDataReader reader)
    {
        var schema = reader.GetColumnSchema();
        var columns = new ColumnMetadata[reader.FieldCount];
        for (var i = 0; i < columns.Length; i++)
            columns[i] = new(schema[i].UdtAssemblyQualifiedName is not null, reader.GetDataTypeName(i));
        return columns;
    }

    internal static string? Read(SqlDataReader reader, int index, ColumnMetadata column)
    {
        if (reader.IsDBNull(index)) return null;
        // CLR values such as hierarchyid and geography show their serialized bytes, as in SSMS. Reading them
        // as objects would need the Microsoft.SqlServer.Types assembly, which ExQL does not ship.
        if (column.IsClr) return Hex(reader.GetSqlBytes(index).Value);
        var type = column.Type;
        if (type is "decimal" or "numeric") return reader.GetSqlDecimal(index).ToString();
        // A vector's value object has no readable text of its own; its string is the JSON array SQL Server accepts.
        if (type == "vector") return reader.GetString(index);
        // A decimal inside a sql_variant can have more digits than .NET decimal holds.
        if (type == "sql_variant" && reader.GetSqlValue(index) is SqlDecimal variant) return variant.ToString();
        return reader.GetValue(index) switch
        {
            byte[] bytes => Hex(bytes),
            DateTime date => DateTimeText(date, type),
            DateTimeOffset date => date.ToString("o", CultureInfo.InvariantCulture),
            bool value => value ? "true" : "false",
            TimeSpan value => value.ToString("c", CultureInfo.InvariantCulture),
            IFormattable value => value.ToString(null, CultureInfo.InvariantCulture),
            object value => value.ToString(),
        };
    }
    private static string Hex(byte[] bytes) => "0x" + Convert.ToHexString(bytes);
    internal static string DateTimeText(DateTime value, string sqlType) => value.ToString(sqlType switch
    {
        "date" => "yyyy-MM-dd",
        "datetime" or "smalldatetime" => "yyyy-MM-ddTHH:mm:ss.fff",
        _ => "yyyy-MM-ddTHH:mm:ss.fffffff",
    }, CultureInfo.InvariantCulture);
    internal static string?[] ReadRow(SqlDataReader reader, ReadOnlySpan<ColumnMetadata> columns)
    {
        var row = new string?[columns.Length];
        for (var i = 0; i < columns.Length; i++) row[i] = Read(reader, i, columns[i]);
        return row;
    }
    public static void WriteJsonRow(Utf8JsonWriter writer, List<Column> columns, string?[] row)
    {
        writer.WriteStartObject();
        for (var i = 0; i < columns.Count; i++)
        {
            writer.WritePropertyName(columns[i].Name);
            if (row[i] is not { } value) writer.WriteNullValue();
            else if (NumericTypes.Contains(columns[i].Type)) writer.WriteRawValue(value);
            else if (columns[i].Type == "bit") writer.WriteBooleanValue(value == "true");
            else writer.WriteStringValue(value);
        }
        writer.WriteEndObject();
    }
    public static string Csv(string? value) => value is null ? "" : "\"" + value.Replace("\"", "\"\"") + "\"";
    public static List<Column> ResultColumns(SqlDataReader reader)
    {
        // Unique labels keep duplicate/unnamed query columns lossless in JSON objects.
        var used = new HashSet<string>(StringComparer.Ordinal);
        return Enumerable.Range(0, reader.FieldCount).Select(i =>
        {
            var name = string.IsNullOrEmpty(reader.GetName(i)) ? $"Column {i + 1}" : reader.GetName(i);
            var unique = name;
            for (var suffix = 2; !used.Add(unique); suffix++) unique = $"{name} ({suffix})";
            return new Column(unique, reader.GetDataTypeName(i), true);
        }).ToList();
    }
}
