using System.Text.Json;
using Microsoft.Data.SqlClient;

namespace Exql;

public sealed record ConnectionProfile(string Id, string Name, string Folder, ConnectionRequest Connection, string? Color = null);
public sealed record ReorderProfilesRequest(List<string> Ids);
public sealed record SaveProfileRequest(string? Id, string Name, string Folder, ConnectionRequest Connection, bool KeepPassword = false, string? Color = null, string? CredentialSourceId = null);

public sealed class ConnectionProfiles(AppPaths paths)
{
    private readonly string path = Path.Combine(paths.Root, "connections.json");
    private readonly object gate = new();
    private readonly JsonSerializerOptions options = new() { WriteIndented = true };

    public List<ConnectionProfile> List()
    {
        lock (gate) return Load();
    }
    public ConnectionProfile Get(string id)
    {
        lock (gate) return Load().Find(p => p.Id == id) ?? throw new InputException("Saved connection not found.", 404);
    }
    private List<ConnectionProfile> Load()
    {
        var profiles = File.Exists(path) ? JsonSerializer.Deserialize<List<ConnectionProfile>>(File.ReadAllText(path)) ?? [] : [];
        for (var i = 0; i < profiles.Count; i++)
            profiles[i] = profiles[i] with { Color = profiles[i].Color is { } color
                ? ConnectionColors.Normalize(color) : ConnectionColors.Next(profiles.Select(profile => profile.Color)) };
        return profiles;
    }
    private void Write(List<ConnectionProfile> profiles)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp = path + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(profiles, options));
        File.Move(temp, path, true);
    }
    public ConnectionProfile Save(SaveProfileRequest request)
    {
        if (!OperatingSystem.IsWindows()) throw new InputException("Saved credentials require Windows.");
        if (string.IsNullOrWhiteSpace(request.Name)) throw new InputException("Connection name is required.");
        lock (gate)
        {
            var profiles = Load();
            var existing = request.Id is null ? null : profiles.Find(p => p.Id == request.Id) ?? throw new InputException("Saved connection not found.", 404);
            var source = existing ?? (request.CredentialSourceId is null ? null : profiles.Find(p => p.Id == request.CredentialSourceId)
                ?? throw new InputException("Credential source connection not found.", 404));
            var id = existing?.Id ?? Guid.NewGuid().ToString("N");
            var color = request.Color is not null ? ConnectionColors.Normalize(request.Color)
                : existing?.Color ?? ConnectionColors.Next(profiles.Select(profile => profile.Color));
            var connection = request.Connection;
            if (request.KeepPassword && source is not null && source.Connection.Authentication != connection.Authentication)
                throw new InputException("The saved credential uses a different authentication type.");
            if (connection.Authentication == "connectionString")
            {
                if (request.KeepPassword)
                {
                    if (source?.Connection.Authentication != "connectionString") throw new InputException("No saved connection string is available.");
                    connection = connection with { ConnectionString = WindowsCredentials.Read(source.Id) };
                }
                var value = Sessions.BuildConnectionString(connection);
                var parsed = new SqlConnectionStringBuilder(value);
                WindowsCredentials.Write(id, parsed.UserID, value);
                connection = new(parsed.DataSource, parsed.InitialCatalog, "connectionString", parsed.UserID, null,
                    parsed.TrustServerCertificate, parsed.Encrypt != SqlConnectionEncryptOption.Optional);
            }
            else
            {
                _ = Sessions.BuildConnectionString(connection);
                if (connection.Authentication == "sql")
                {
                    if (request.KeepPassword && source?.Connection.Authentication == "sql")
                        WindowsCredentials.Write(id, connection.Username ?? "", WindowsCredentials.Read(source.Id));
                    else WindowsCredentials.Write(id, connection.Username ?? "", connection.Password ?? "");
                }
                else if (existing?.Connection.Authentication is "sql" or "connectionString") WindowsCredentials.Delete(id);
            }
            var profile = new ConnectionProfile(id, request.Name.Trim(), request.Folder.Trim(), connection with { Password = null, ConnectionString = null }, color);
            // An edit keeps the profile's place in the order the user chose.
            var index = profiles.FindIndex(p => p.Id == id);
            if (index >= 0) profiles[index] = profile;
            else profiles.Add(profile);
            Write(profiles);
            return profile;
        }
    }
    public void Reorder(List<string> ids)
    {
        lock (gate)
        {
            // Profiles the caller did not know about stay, after the ones it ordered.
            Write(Load().OrderBy(profile => ids.IndexOf(profile.Id) is var index and >= 0 ? index : int.MaxValue).ToList());
        }
    }
    /// <summary>The profile and its connection with the saved credential, read under one lock so both come from the same save.</summary>
    public (ConnectionProfile Profile, ConnectionRequest Connection) Resolve(string id)
    {
        lock (gate)
        {
            var profile = Get(id);
            return (profile, profile.Connection with
            {
                Password = profile.Connection.Authentication == "sql" ? WindowsCredentials.Read(id) : null,
                ConnectionString = profile.Connection.Authentication == "connectionString" ? WindowsCredentials.Read(id) : null,
            });
        }
    }
    public void Delete(string id)
    {
        lock (gate)
        {
            var profiles = Load();
            if (profiles.All(p => p.Id != id)) throw new InputException("Saved connection not found.", 404);
            WindowsCredentials.Delete(id);
            profiles.RemoveAll(p => p.Id == id);
            Write(profiles);
        }
    }
}
