using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;

namespace Exql;

internal static class IssueProof
{
    public static Task<string> SolveAsync(string token, int difficulty, CancellationToken cancellationToken) =>
        Task.Run(() => Solve(token, difficulty, cancellationToken), cancellationToken);

    private static string Solve(string token, int difficulty, CancellationToken cancellationToken)
    {
        if (difficulty is < 0 or > 24) throw new ArgumentOutOfRangeException(nameof(difficulty));
        cancellationToken.ThrowIfCancellationRequested();
        if (difficulty == 0) return "0";

        var prefixLength = Encoding.UTF8.GetByteCount(token) + 1;
        var input = new byte[prefixLength + 20]; // Largest possible decimal ulong nonce.
        Encoding.UTF8.GetBytes(token, input);
        input[prefixLength - 1] = (byte)':';
        Span<byte> digest = stackalloc byte[32];
        for (ulong candidate = 0; ; candidate++)
        {
            if ((candidate & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
            Utf8Formatter.TryFormat(candidate, input.AsSpan(prefixLength), out var length);
            SHA256.HashData(input.AsSpan(0, prefixLength + length), digest);
            if (HasLeadingZeroBits(digest, difficulty))
                return Encoding.ASCII.GetString(input, prefixLength, length);
        }
    }

    internal static bool HasLeadingZeroBits(ReadOnlySpan<byte> digest, int difficulty)
    {
        var bytes = difficulty / 8;
        var bits = difficulty % 8;
        for (var index = 0; index < bytes; index++)
            if (digest[index] != 0) return false;
        return bits == 0 || (digest[bytes] >> (8 - bits)) == 0;
    }
}
