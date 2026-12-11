using System.Globalization;
using System.Net;
using Exql;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.FileProviders;
using System.Reflection;

namespace Exql;

public static class ExqlHost
{
    public static WebApplication Build(string[] args, bool desktop = false, string? token = null,
        string? appVersion = null, Func<string?>? webViewVersion = null,
        Func<HttpMessageHandler>? issueIntakeHandler = null)
    {
        CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;
        var builder = WebApplication.CreateBuilder(args);
        builder.WebHost.UseUrls(desktop ? "http://127.0.0.1:0" : $"http://127.0.0.1:{builder.Configuration.GetValue("DevHostPort", 5274)}");
        builder.Services.AddSingleton<Sessions>();
        builder.Services.AddSingleton(new AppPaths(builder.Configuration["DataDirectory"] ?? AppPaths.DefaultRoot));
        builder.Services.AddSingleton<ConnectionProfiles>();
        builder.Services.AddSingleton<ScriptFolders>();
        builder.Services.AddSingleton<TempQueries>();
        builder.Services.AddSingleton<WorkspaceStore>();
        // Journeys point the development host at a local fake service. The desktop app always uses the real one.
        var issueIntake = desktop ? null : builder.Configuration["IssueIntakeUrl"];
        builder.Services.AddIssueReporting(appVersion, webViewVersion, issueIntakeHandler,
            issueIntake is null ? IssueIntake.ServiceAddress : new Uri(issueIntake, UriKind.Absolute));
        builder.Environment.WebRootFileProvider = new ManifestEmbeddedFileProvider(Assembly.GetExecutingAssembly(), "wwwroot");
        builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
        var app = builder.Build();
        var diagnostics = app.Services.GetRequiredService<IssueDiagnostics>();

        // This is a local database tool, not a network service. Block DNS rebinding and cross-origin requests.
        app.Use(async (context, next) =>
        {
            if (context.Connection.RemoteIpAddress is not { } address || !IPAddress.IsLoopback(address)
                || context.Request.Host.Host is not ("127.0.0.1" or "localhost" or "[::1]"))
            { context.Response.StatusCode = 403; return; }
            context.Response.Headers["X-Content-Type-Options"] = "nosniff";
            context.Response.Headers["Referrer-Policy"] = "no-referrer";
            if (context.Request.Path.StartsWithSegments("/api"))
            {
                context.Response.Headers.CacheControl = "no-store";
                var origin = context.Request.Headers.Origin.ToString();
                var allowed = origin.Length == 0 || origin == $"http://{context.Request.Host}" || (!desktop && origin is "http://127.0.0.1:5173" or "http://localhost:5173");
                if (!allowed || context.Request.Headers["X-Exql-Client"] != "1" || (desktop && context.Request.Headers["X-Exql-Token"] != token))
                { context.Response.StatusCode = 403; return; }
            }
            var operation = context.GetEndpoint()?.Metadata.GetMetadata<DiagnosticEndpoint>()?.Operation;
            DiagnosticOutcome? outcome = null;
            try { await next(context); }
            catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
            { outcome = DiagnosticOutcome.Cancelled; }
            catch (Exception error) when (error is InputException or SqlException or ArgumentException or System.Text.Json.JsonException)
            {
                outcome = error is SqlException ? DiagnosticOutcome.DatabaseError : DiagnosticOutcome.InvalidInput;
                if (context.Response.HasStarted) { context.Abort(); return; }
                context.Response.StatusCode = error is InputException input ? input.Status : 400;
                await context.Response.WriteAsJsonAsync(new { error = error.Message });
            }
            catch (Exception)
            {
                outcome = DiagnosticOutcome.Failed;
                throw;
            }
            finally
            {
                if (operation is { } name)
                    diagnostics.Record(name, outcome ?? (context.Response.StatusCode < 400
                        ? DiagnosticOutcome.Completed : DiagnosticOutcome.Failed));
            }
        });

        app.MapIssueReporting();
        app.MapGet("/api/profiles", (ConnectionProfiles profiles) => profiles.List());
        app.MapGet("/api/script-folders", (ScriptFolders folders) => folders.List());
        app.MapPost("/api/script-folders", (AddScriptFolderRequest request, ScriptFolders folders) => folders.Add(request.Path));
        app.MapDelete("/api/script-folders/{id}", (string id, ScriptFolders folders) => { folders.Delete(id); return Results.NoContent(); });
        app.MapGet("/api/script-folders/{id}/scripts", (string id, ScriptFolders folders) => folders.Scripts(id));
        app.MapGet("/api/script-folders/{id}/script", (string id, string path, ScriptFolders folders) => folders.Read(id, path));
        app.MapPost("/api/temp-queries", (SaveTempQueryRequest request, TempQueries queries) => queries.Save(request.Name, request.Sql));
        app.MapGet("/api/workspace/{key}", (string key, WorkspaceStore workspace) => new { value = workspace.Read(key) });
        app.MapPost("/api/workspace/{key}", (string key, System.Text.Json.JsonElement value, WorkspaceStore workspace) => { workspace.Write(key, value); return Results.NoContent(); });
        app.MapPost("/api/profiles", (SaveProfileRequest request, ConnectionProfiles profiles) => profiles.Save(request));
        app.MapPost("/api/profiles/order", (ReorderProfilesRequest request, ConnectionProfiles profiles) => { profiles.Reorder(request.Ids); return Results.NoContent(); });
        app.MapDelete("/api/profiles/{id}", (string id, ConnectionProfiles profiles) => { profiles.Delete(id); return Results.NoContent(); });
        app.MapPost("/api/profiles/{id}/connect", async (string id, ConnectionProfiles profiles, Sessions sessions, HttpContext context, CancellationToken ct) =>
        {
            var (profile, connection) = profiles.Resolve(id);
            return await Connect(connection, sessions, context, ct, profile);
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.Connect));
        app.MapPost("/api/connect", (ConnectionRequest request, Sessions sessions, HttpContext context, CancellationToken ct) => Connect(request, sessions, context, ct))
            .WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.Connect));
        static async Task<IResult> Connect(ConnectionRequest request, Sessions sessions, HttpContext context, CancellationToken ct, ConnectionProfile? profile = null)
        {
            var page = context.Request.Headers["X-Exql-Page"].FirstOrDefault();
            await sessions.Claim(page);
            var connectionString = Sessions.BuildConnectionString(request);
            await using var connection = new SqlConnection(connectionString);
            await connection.OpenAsync(ct);
            var catalog = await Database.Catalog(connection, ct);
            return Results.Ok(new { id = sessions.Add(connectionString, page), name = profile?.Name ?? connection.Database, color = profile?.Color, profileId = profile?.Id, catalog, database = connection.Database, server = connection.DataSource, serverVersion = connection.ServerVersion });
        }

        var api = app.MapGroup("/api/sessions/{id}");
        api.AddEndpointFilter(async (invocation, next) =>
        {
            var id = invocation.HttpContext.Request.RouteValues["id"]!.ToString()!;
            var sessions = invocation.HttpContext.RequestServices.GetRequiredService<Sessions>();
            var session = sessions.Get(id);
            await session.Gate.WaitAsync(invocation.HttpContext.RequestAborted);
            try
            {
                _ = sessions.Get(id);
                invocation.HttpContext.Items["session"] = session;
                return await next(invocation);
            }
            finally { session.Gate.Release(); }
        });
        DatabaseSession Session(HttpContext context) => (DatabaseSession)context.Items["session"]!;
        api.MapDelete("", (string id, Sessions sessions) => { sessions.Remove(id); return Results.NoContent(); });
        api.MapGet("/catalog", async (HttpContext context, CancellationToken ct) =>
        {
            await using var connection = await Database.Open(Session(context), ct);
            return await Database.Catalog(connection, ct);
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.LoadCatalog));
        api.MapPost("/table", async (TableRequest request, HttpContext context, CancellationToken ct) =>
        {
            await using var connection = await Database.Open(Session(context), ct);
            return await Database.Page(connection, request, ct);
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.LoadTable));
        api.MapPost("/structure", async (StructureRequest request, HttpContext context, CancellationToken ct) =>
        {
            await using var connection = await Database.Open(Session(context), ct);
            return await Structure.Read(connection, request.Schema, request.Table, ct);
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.LoadStructure));
        api.MapPost("/edit", async (EditRequest request, HttpContext context, CancellationToken ct) =>
        {
            await using var connection = await Database.Open(Session(context), ct);
            await Database.Edit(connection, request, ct);
            return Results.Ok(new { saved = request.Rows.Count });
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.SaveEdits));
        api.MapPost("/query", async (QueryRequest request, HttpContext context, CancellationToken ct) =>
        {
            await using var connection = await Database.Open(Session(context), ct);
            return await QueryStore.Run(Session(context), connection, request.Sql, request.TimeoutSeconds ?? QueryStore.DefaultTimeoutSeconds, ct);
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.RunQuery));
        api.MapGet("/results/{resultId}", (string resultId, int offset, HttpContext context, CancellationToken ct) => QueryStore.Page(Session(context), resultId, offset, ct)).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.PageResults));
        api.MapPost("/export", async (ExportRequest request, HttpContext context, CancellationToken ct) =>
        {
            if (request.Format is not ("csv" or "json")) throw new InputException("Choose CSV or JSON.");
            if (request.ResultId is not null)
            {
                var result = QueryStore.Get(Session(context), request.ResultId);
                await QueryStore.Export(context.Response, request.Format, result.Columns, QueryStore.Rows(result, ct), ct);
            }
            else if (request.Table is not null)
            {
                await using var connection = await Database.Open(Session(context), ct);
                var columns = await Database.Columns(connection, request.Table.Schema, request.Table.Table, ct);
                await using var command = Database.Select(connection, request.Table, columns, false);
                await using var reader = await command.ExecuteReaderAsync(ct);
                await QueryStore.Export(context.Response, request.Format, columns, QueryStore.ReadRows(reader, ct), ct);
            }
            else throw new InputException("Choose a table or query result to export.");
        }).WithMetadata(new DiagnosticEndpoint(DiagnosticOperation.Export));
        app.UseDefaultFiles();
        app.UseStaticFiles(new StaticFileOptions { OnPrepareResponse = ctx => ctx.Context.Response.Headers["Content-Security-Policy"] = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
        app.MapFallbackToFile("index.html");
        return app;

    }
}
