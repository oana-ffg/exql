using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Exql;

internal enum DiagnosticOperation { Connect, LoadCatalog, LoadTable, LoadStructure, SaveEdits, RunQuery, PageResults, Export }
internal sealed record DiagnosticEndpoint(DiagnosticOperation Operation);
internal enum DiagnosticOutcome { Completed, InvalidInput, DatabaseError, Cancelled, Failed }

internal sealed record IssueEnvironment(string AppVersion, string Os);
internal sealed record DiagnosticPreview(string Text, string Proof);

internal sealed class IssueDiagnostics(string? appVersion, Func<string?>? webViewVersion)
{
    internal const int MaxLogBytes = 50_000;
    private const int RecentLimit = 30;
    private static readonly Regex VersionPattern = new(@"\A[0-9][0-9A-Za-z.+-]{0,63}\z", RegexOptions.CultureInvariant);
    private readonly Queue<(DiagnosticOperation, DiagnosticOutcome)> recent = new(RecentLimit);
    private readonly byte[] signingKey = RandomNumberGenerator.GetBytes(32);

    public IssueEnvironment EnvironmentInfo { get; } = new(
        SafeVersion(appVersion) ?? ReadPackageVersion(),
        $"{(OperatingSystem.IsWindows() ? "Windows" : OperatingSystem.IsMacOS() ? "macOS" : OperatingSystem.IsLinux() ? "Linux" : "Other")} {Environment.OSVersion.Version} ({RuntimeInformation.OSArchitecture})");

    public void Record(DiagnosticOperation operation, DiagnosticOutcome outcome)
    {
        lock (recent)
        {
            if (recent.Count == RecentLimit) recent.Dequeue();
            recent.Enqueue((operation, outcome));
        }
    }

    public DiagnosticPreview Preview()
    {
        var text = new StringBuilder($"ExQL version: {EnvironmentInfo.AppVersion}\nOS: {EnvironmentInfo.Os}");
        if (SafeVersion(webViewVersion?.Invoke()) is { } runtime)
            text.Append("\nWebView2 runtime version: ").Append(runtime);

        // Only fixed names and categories are recorded. No request values or exception text enter this buffer.
        lock (recent)
        {
            if (recent.Count > 0) text.Append("\nRecent operations (oldest first):");
            foreach (var (operation, outcome) in recent)
                text.Append("\n- ").Append(operation).Append(": ").Append(outcome);
        }
        var preview = text.ToString();
        return new(preview, Convert.ToHexString(Sign(preview)));
    }

    public bool IsReviewedPreview(DiagnosticPreview preview)
    {
        if (preview.Text is null || Encoding.UTF8.GetByteCount(preview.Text) > MaxLogBytes || preview.Proof?.Length != 64)
            return false;
        Span<byte> proof = stackalloc byte[32];
        return Convert.FromHexString(preview.Proof, proof, out _, out _) == System.Buffers.OperationStatus.Done
            && CryptographicOperations.FixedTimeEquals(proof, Sign(preview.Text));
    }

    private byte[] Sign(string text) => HMACSHA256.HashData(signingKey, Encoding.UTF8.GetBytes(text));

    private static string? SafeVersion(string? version)
    {
        if (string.IsNullOrWhiteSpace(version)) return null;
        version = version.Trim();
        if (version[0] is 'v' or 'V') version = version[1..];
        return VersionPattern.IsMatch(version) ? version : null;
    }

    private static string ReadPackageVersion()
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Exql.Package.json")
            ?? throw new InvalidOperationException("ExQL package version resource is missing.");
        using var package = JsonDocument.Parse(stream);
        return SafeVersion(package.RootElement.GetProperty("version").GetString())
            ?? throw new InvalidOperationException("ExQL package version is invalid.");
    }
}
