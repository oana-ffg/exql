using System.Collections.Concurrent;
using Microsoft.Data.SqlClient;

namespace Exql;

public sealed class DatabaseSession(string connectionString, string? page = null) : IDisposable
{
    public string ConnectionString { get; } = connectionString;
    public string? Page { get; } = page;
    public SemaphoreSlim Gate { get; } = new(1, 1);
    public Dictionary<string, StoredResult> Results { get; } = [];
    public void ClearResults()
    {
        // One file that cannot be deleted must not leave the others behind.
        List<Exception> failures = [];
        foreach (var result in Results.Values)
        {
            try { File.Delete(result.Path); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { failures.Add(error); }
        }
        Results.Clear();
        if (failures.Count > 0) throw new AggregateException("Query result files could not be deleted.", failures);
    }
    public void Dispose() => ClearResults();
}

public sealed record StoredResult(string Path, List<Column> Columns, long RowCount, IReadOnlyList<long> PageOffsets);

public sealed class Sessions : IDisposable
{
    private readonly ConcurrentDictionary<string, DatabaseSession> sessions = new();
    private readonly Lock ownership = new();
    private string? currentPage;

    /// <summary>
    /// Makes a page load the owner of the workspace and retires the sessions of earlier ones.
    /// A reload can leave sessions nothing can reach, including connects it interrupted.
    /// </summary>
    public async Task Claim(string? page)
    {
        if (page is null) return;
        List<DatabaseSession> retired = [];
        lock (ownership)
        {
            if (page == currentPage) return;
            currentPage = page;
            foreach (var (id, session) in sessions)
                if (session.Page is not null && sessions.TryRemove(id, out _)) retired.Add(session);
        }
        List<Exception> failures = [];
        foreach (var session in retired)
        {
            // An operation in progress may still be using its result files. This waits even if the claiming
            // request is cancelled, because nothing else owns these sessions any more to delete their files.
            await session.Gate.WaitAsync();
            try { Dispose(session, failures); }
            finally { session.Gate.Release(); }
        }
        ThrowIfAny(failures);
    }

    public string Add(string connectionString, string? page = null)
    {
        lock (ownership)
        {
            if (page is not null && page != currentPage) throw new InputException("This page was replaced by a newer one.", 409);
            if (sessions.Count >= 20) throw new InputException("Disconnect an existing session before opening another.");
            var id = Guid.NewGuid().ToString("N");
            sessions[id] = new DatabaseSession(connectionString, page);
            return id;
        }
    }
    public DatabaseSession Get(string id) => sessions.TryGetValue(id, out var session)
        ? session : throw new InputException("Connection expired. Please reconnect.", 404);
    public void Remove(string id)
    {
        if (sessions.TryRemove(id, out var session)) session.Dispose();
    }
    public void Dispose()
    {
        List<Exception> failures = [];
        foreach (var session in sessions.Values) Dispose(session, failures);
        ThrowIfAny(failures);
    }
    // Every session is disposed before failures are reported, because nothing else would delete their files.
    private static void Dispose(DatabaseSession session, List<Exception> failures)
    {
        try { session.Dispose(); }
        catch (AggregateException error) { failures.AddRange(error.InnerExceptions); }
    }
    private static void ThrowIfAny(List<Exception> failures)
    {
        if (failures.Count > 0) throw new AggregateException("Query result files of closed sessions could not be deleted.", failures);
    }

    public static string BuildConnectionString(ConnectionRequest request)
    {
        if (request.Authentication == "connectionString")
        {
            SqlConnectionStringBuilder parsed;
            try { parsed = new SqlConnectionStringBuilder(request.ConnectionString ?? ""); }
            catch (ArgumentException) { throw new InputException("Invalid SQL Server connection string. Check its keywords, values, and quoting."); }
            if (string.IsNullOrWhiteSpace(parsed.DataSource) || string.IsNullOrWhiteSpace(parsed.InitialCatalog))
                throw new InputException("The connection string must include Server (Data Source) and Database (Initial Catalog).");
            parsed.ApplicationName = "ExQL";
            parsed.Pooling = false;
            parsed.PersistSecurityInfo = false;
            return parsed.ConnectionString;
        }
        if (string.IsNullOrWhiteSpace(request.Server) || string.IsNullOrWhiteSpace(request.Database))
            throw new InputException("Server and database are required.");
        var builder = new SqlConnectionStringBuilder
        {
            DataSource = request.Server.Trim(),
            InitialCatalog = request.Database.Trim(),
            ConnectTimeout = 20,
            TrustServerCertificate = request.TrustServerCertificate,
            Encrypt = request.Encrypt ? SqlConnectionEncryptOption.Mandatory : SqlConnectionEncryptOption.Optional,
            ApplicationName = "ExQL",
            Pooling = false,
        };
        switch (request.Authentication)
        {
            case "windows": builder.IntegratedSecurity = true; break;
            case "sql":
                if (string.IsNullOrWhiteSpace(request.Username)) throw new InputException("Username is required.");
                builder.UserID = request.Username; builder.Password = request.Password ?? ""; break;
            case "entra":
                builder.Authentication = SqlAuthenticationMethod.ActiveDirectoryInteractive;
                if (!string.IsNullOrWhiteSpace(request.Username)) builder.UserID = request.Username;
                break;
            default: throw new InputException("Choose Windows, SQL Server, or Microsoft Entra authentication.");
        }
        return builder.ConnectionString;
    }
}
