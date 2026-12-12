using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;

namespace DotAbyssClient;

internal sealed class AssetManager
{
    private const int CopyBufferSize = 1024 * 1024;
    private readonly AssetDownloadSettings _settings;
    private readonly string[] _localCacheRoots;

    public AssetManager(AssetDownloadSettings settings)
    {
        _settings = settings;
        _localCacheRoots = ResolveLocalCacheRoots(settings.AllowLocalClientCache ? settings.ClientDirectory : null);
    }

    public List<BundleDownloadItem> BuildBundleList(CatalogFile catalog, string baseUrl)
    {
        var normalizedBaseUrl = AssetProfile.EnsureTrailingSlash(baseUrl);
        var byFileName = new Dictionary<string, BundleDownloadItem>(StringComparer.OrdinalIgnoreCase);

        foreach (var location in catalog.Locations)
        {
            if (!IsBundleLocation(location))
                continue;
            if (!_settings.IncludeLocal && IsLocalLoadPath(location.InternalId))
                continue;

            var remoteRelativePath = GetRelativePathFromInternalId(location.InternalId);
            if (string.IsNullOrWhiteSpace(remoteRelativePath))
                continue;

            var data = location.Data as AssetBundleRequestOptionsDump;
            var effectiveHash = BundlePathMapper.ResolveEffectiveHash(data?.Hash, remoteRelativePath);
            var outputRelativePath = BundlePathMapper.ToCasRelativePath(effectiveHash);
            var url = CombineUrl(normalizedBaseUrl, remoteRelativePath);
            var outputPath = Path.Combine(_settings.OutputDirectory, outputRelativePath.Replace('/', Path.DirectorySeparatorChar));

            if (!byFileName.TryGetValue(remoteRelativePath, out var item))
            {
                byFileName.Add(remoteRelativePath, new BundleDownloadItem
                {
                    RemoteRelativePath = remoteRelativePath,
                    OutputRelativePath = outputRelativePath,
                    BundleName = data?.BundleName,
                    Url = url,
                    OutputPath = outputPath,
                    ExpectedSize = data?.BundleSize ?? 0,
                    Hash = effectiveHash,
                    RawCatalogHash = data?.Hash,
                    Crc = data?.Crc ?? 0,
                    ProviderId = location.ProviderId
                });
                continue;
            }

            item.ExpectedSize = Math.Max(item.ExpectedSize, data?.BundleSize ?? 0);
            if (string.IsNullOrWhiteSpace(item.BundleName) && !string.IsNullOrWhiteSpace(data?.BundleName))
                item.BundleName = data.BundleName;
            if (item.Crc == 0)
                item.Crc = data?.Crc ?? 0;
        }

        return byFileName.Values.OrderBy(i => i.RemoteRelativePath, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public async Task<DownloadSummary> DownloadAsync(IReadOnlyList<BundleDownloadItem> items, CancellationToken cancellationToken = default)
    {
        using var httpClient = new HttpClient(DotAbyssClient.CreateTls12Handler(_settings.ParallelDownloads))
        {
            Timeout = TimeSpan.FromMinutes(10)
        };
        httpClient.DefaultRequestHeaders.UserAgent.ParseAdd("DotAbyssClient/1.0");

        var completed = 0;
        var downloaded = 0;
        var reusedLocal = 0;
        var skipped = 0;
        var failed = 0;
        long completedBytes = 0;
        var totalBytes = items.Sum(i => i.ExpectedSize);
        var failures = new List<DownloadFailure>();
        var failureLock = new object();

        using var timer = new Timer(_ =>
        {
            var done = Volatile.Read(ref completed);
            var okBytes = Interlocked.Read(ref completedBytes);
            Console.Write($"\rDone {done}/{items.Count} | downloaded {Volatile.Read(ref downloaded)} (local {Volatile.Read(ref reusedLocal)}) | skipped {Volatile.Read(ref skipped)} | failed {Volatile.Read(ref failed)} | {Format.Bytes(okBytes)}/{Format.Bytes(totalBytes)}   ");
        }, null, TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(2));

        await Parallel.ForEachAsync(
            items,
            new ParallelOptions { MaxDegreeOfParallelism = _settings.ParallelDownloads, CancellationToken = cancellationToken },
            async (item, token) =>
            {
                var result = await DownloadOneAsync(httpClient, item, token);
                Interlocked.Increment(ref completed);
                Interlocked.Add(ref completedBytes, result.CompletedBytes);

                switch (result.Status)
                {
                    case DownloadStatus.Downloaded:
                        Interlocked.Increment(ref downloaded);
                        if (result.FromLocalClientCache)
                            Interlocked.Increment(ref reusedLocal);
                        break;
                    case DownloadStatus.Skipped:
                        Interlocked.Increment(ref skipped);
                        break;
                    case DownloadStatus.Failed:
                        Interlocked.Increment(ref failed);
                        lock (failureLock)
                            failures.Add(new DownloadFailure(item, result.Error ?? "unknown error"));
                        break;
                }
            });

        timer.Change(Timeout.Infinite, Timeout.Infinite);
        Console.WriteLine();

        WriteFailures(failures, Path.Combine(_settings.OutputDirectory, "download_failures.tsv"));
        return new DownloadSummary(downloaded, reusedLocal, skipped, failed);
    }

    public static void WriteManifest(IEnumerable<BundleDownloadItem> items, string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        using var writer = new StreamWriter(path, false, new UTF8Encoding(false));
        writer.WriteLine("remoteRelativePath\toutputRelativePath\tbundleName\turl\texpectedSize\thash\tcrc\tproviderId");
        foreach (var item in items)
        {
            writer.Write(Tsv(item.RemoteRelativePath));
            writer.Write('\t');
            writer.Write(Tsv(item.OutputRelativePath));
            writer.Write('\t');
            writer.Write(Tsv(item.BundleName));
            writer.Write('\t');
            writer.Write(Tsv(item.Url));
            writer.Write('\t');
            writer.Write(item.ExpectedSize.ToString(CultureInfo.InvariantCulture));
            writer.Write('\t');
            writer.Write(Tsv(item.Hash));
            writer.Write('\t');
            writer.Write(item.Crc.ToString(CultureInfo.InvariantCulture));
            writer.Write('\t');
            writer.WriteLine(Tsv(item.ProviderId));
        }
    }

    private async Task<DownloadResult> DownloadOneAsync(HttpClient httpClient, BundleDownloadItem item, CancellationToken cancellationToken)
    {
        if (!_settings.Overwrite && IsComplete(item.OutputPath, item.ExpectedSize, out var completeLength))
            return DownloadResult.Skipped(completeLength);

        var partPath = item.OutputPath + ".part";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(item.OutputPath))!);

        if (TryCopyFromLocalClientCache(item, partPath, out var cachedLength))
        {
            PromotePartFile(partPath, item.OutputPath);
            return DownloadResult.Downloaded(cachedLength, fromLocalClientCache: true);
        }

        Exception? lastError = null;
        for (var attempt = 0; attempt <= _settings.Retries; attempt++)
        {
            try
            {
                var partLength = File.Exists(partPath) ? new FileInfo(partPath).Length : 0;
                if (item.ExpectedSize > 0 && partLength == item.ExpectedSize)
                {
                    PromotePartFile(partPath, item.OutputPath);
                    return DownloadResult.Downloaded(partLength);
                }

                if (item.ExpectedSize > 0 && partLength > item.ExpectedSize)
                {
                    File.Delete(partPath);
                    partLength = 0;
                }

                using var request = new HttpRequestMessage(HttpMethod.Get, item.Url);
                if (partLength > 0)
                    request.Headers.Range = new RangeHeaderValue(partLength, null);

                using var response = await httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
                var append = partLength > 0 && response.StatusCode == System.Net.HttpStatusCode.PartialContent;
                if (partLength > 0 && response.StatusCode == System.Net.HttpStatusCode.OK)
                {
                    File.Delete(partPath);
                    partLength = 0;
                    append = false;
                }

                response.EnsureSuccessStatusCode();
                await using (var input = await response.Content.ReadAsStreamAsync(cancellationToken))
                await using (var output = new FileStream(
                    partPath,
                    append ? FileMode.Append : FileMode.Create,
                    FileAccess.Write,
                    FileShare.None,
                    CopyBufferSize,
                    FileOptions.Asynchronous | FileOptions.SequentialScan))
                {
                    await input.CopyToAsync(output, CopyBufferSize, cancellationToken);
                }

                var downloadedLength = new FileInfo(partPath).Length;
                if (item.ExpectedSize > 0 && downloadedLength != item.ExpectedSize)
                    throw new IOException($"Size mismatch: expected {item.ExpectedSize}, got {downloadedLength}.");

                PromotePartFile(partPath, item.OutputPath);
                return DownloadResult.Downloaded(downloadedLength);
            }
            catch (Exception ex) when (attempt < _settings.Retries)
            {
                lastError = ex;
                var delay = TimeSpan.FromMilliseconds(500 * Math.Pow(2, attempt));
                await Task.Delay(delay, cancellationToken);
            }
            catch (Exception ex)
            {
                lastError = ex;
                break;
            }
        }

        return DownloadResult.Failed(lastError?.Message ?? "unknown error");
    }

    private bool TryCopyFromLocalClientCache(BundleDownloadItem item, string partPath, out long copiedLength)
    {
        copiedLength = 0;
        if (_localCacheRoots.Length == 0 || string.IsNullOrWhiteSpace(item.BundleName))
            return false;

        var cacheHash = !string.IsNullOrWhiteSpace(item.RawCatalogHash) ? item.RawCatalogHash : item.Hash;
        if (string.IsNullOrWhiteSpace(cacheHash))
            return false;

        foreach (var cacheRoot in _localCacheRoots)
        {
            var dataPath = Path.Combine(cacheRoot, item.BundleName, cacheHash, "__data");
            if (!File.Exists(dataPath))
                continue;

            var info = new FileInfo(dataPath);
            if (item.ExpectedSize > 0 && info.Length != item.ExpectedSize)
                continue;

            File.Copy(dataPath, partPath, overwrite: true);
            copiedLength = info.Length;
            return true;
        }

        return false;
    }

    private static string[] ResolveLocalCacheRoots(string? clientDirectory)
    {
        if (string.IsNullOrWhiteSpace(clientDirectory) || !Directory.Exists(clientDirectory))
            return Array.Empty<string>();

        var roots = new List<string>();
        foreach (var dataDirName in new[] { "ドットアビスX_Data", "ドットアビス_Data" })
        {
            var candidate = Path.Combine(clientDirectory, dataDirName, "Caches");
            if (Directory.Exists(candidate))
                roots.Add(candidate);
        }

        if (roots.Count == 0 && Path.GetFileName(clientDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
            .Equals("Caches", StringComparison.OrdinalIgnoreCase))
        {
            roots.Add(clientDirectory);
        }

        return roots.ToArray();
    }

    internal static bool IsBundleLocation(CatalogLocation location)
    {
        if (location.InternalId == null
            || !string.Equals(location.ResourceType?.FullName, "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource", StringComparison.Ordinal))
        {
            return false;
        }

        // Standard Unity AssetBundle: internalId ends with .bundle.
        if (location.InternalId.EndsWith(".bundle", StringComparison.OrdinalIgnoreCase))
            return true;

        // Remote CRI streaming resources (.awb): registered via CriResourceProvider without .bundle suffix.
        return string.Equals(location.ProviderId, "CriWare.Assets.CriResourceProvider", StringComparison.Ordinal);
    }

    internal static bool IsLocalLoadPath(string? internalId)
    {
        return internalId != null && internalId.Contains("LocalLoadPath", StringComparison.Ordinal);
    }

    internal static string GetRelativePathFromInternalId(string? internalId)
    {
        if (string.IsNullOrWhiteSpace(internalId))
            return string.Empty;

        var normalized = internalId.Replace('\\', '/');
        var queryIndex = normalized.IndexOf('?', StringComparison.Ordinal);
        if (queryIndex >= 0)
            normalized = normalized[..queryIndex];

        var placeholderEnd = normalized.IndexOf("}/", StringComparison.Ordinal);
        if (placeholderEnd >= 0)
            return normalized[(placeholderEnd + 2)..].TrimStart('/');

        if (Uri.TryCreate(normalized, UriKind.Absolute, out var uri))
            return uri.AbsolutePath.TrimStart('/');

        return normalized.TrimStart('/');
    }

    internal static string CombineUrl(string baseUrl, string relativePath)
    {
        var escapedPath = string.Join(
            "/",
            relativePath
                .Split('/', StringSplitOptions.RemoveEmptyEntries)
                .Select(Uri.EscapeDataString));
        return AssetProfile.EnsureTrailingSlash(baseUrl) + escapedPath;
    }

    private static bool IsComplete(string path, long expectedSize, out long length)
    {
        if (!File.Exists(path))
        {
            length = 0;
            return false;
        }

        length = new FileInfo(path).Length;
        return expectedSize <= 0 || length == expectedSize;
    }

    private static void PromotePartFile(string partPath, string outputPath)
    {
        if (File.Exists(outputPath))
            File.Delete(outputPath);
        File.Move(partPath, outputPath);
    }

    private static void WriteFailures(IEnumerable<DownloadFailure> failures, string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        using var writer = new StreamWriter(path, false, new UTF8Encoding(false));
        writer.WriteLine("remoteRelativePath\toutputRelativePath\turl\terror");
        foreach (var failure in failures)
        {
            writer.Write(Tsv(failure.Item.RemoteRelativePath));
            writer.Write('\t');
            writer.Write(Tsv(failure.Item.OutputRelativePath));
            writer.Write('\t');
            writer.Write(Tsv(failure.Item.Url));
            writer.Write('\t');
            writer.WriteLine(Tsv(failure.Error));
        }
    }

    private static string Tsv(string? value)
    {
        return (value ?? string.Empty)
            .Replace("\t", " ", StringComparison.Ordinal)
            .Replace("\r", " ", StringComparison.Ordinal)
            .Replace("\n", " ", StringComparison.Ordinal);
    }
}

internal static class BundlePathMapper
{
    public static string ResolveEffectiveHash(string? catalogHash, string remoteRelativePath)
    {
        if (!string.IsNullOrWhiteSpace(catalogHash))
        {
            var trimmed = catalogHash.Trim().ToLowerInvariant();
            if (trimmed.Length >= 4 && trimmed.All(Uri.IsHexDigit) && trimmed.Any(c => c != '0'))
                return trimmed;
        }

        var normalized = remoteRelativePath.Replace('\\', '/').Trim('/');
        var sha = SHA256.HashData(Encoding.UTF8.GetBytes(normalized));
        return Convert.ToHexString(sha.AsSpan(0, 16)).ToLowerInvariant();
    }

    public static string ToCasRelativePath(string effectiveHash)
    {
        if (string.IsNullOrWhiteSpace(effectiveHash) || effectiveHash.Length < 2)
            throw new ArgumentException("Effective CAS hash must be at least 2 characters.", nameof(effectiveHash));

        var lower = effectiveHash.Trim().ToLowerInvariant();
        return $"cas/{lower[..2]}/{lower}.bin";
    }

    public static string ToCasRelativePath(string? catalogHash, string remoteRelativePath)
    {
        return ToCasRelativePath(ResolveEffectiveHash(catalogHash, remoteRelativePath));
    }
}

internal sealed class AssetDownloadSettings
{
    public required string OutputDirectory { get; init; }
    public string? ClientDirectory { get; init; }
    public bool AllowLocalClientCache { get; init; } = true;
    public int ParallelDownloads { get; init; } = 8;
    public int Retries { get; init; } = 3;
    public bool Overwrite { get; init; }
    public bool IncludeLocal { get; init; }
}

internal sealed class BundleDownloadItem
{
    public required string RemoteRelativePath { get; init; }
    public required string OutputRelativePath { get; init; }
    public string? BundleName { get; set; }
    public required string Url { get; init; }
    public required string OutputPath { get; init; }
    public long ExpectedSize { get; set; }
    public string? Hash { get; set; }
    public string? RawCatalogHash { get; init; }
    public uint Crc { get; set; }
    public string? ProviderId { get; init; }
}

internal enum DownloadStatus
{
    Downloaded,
    Skipped,
    Failed
}

internal readonly record struct DownloadResult(DownloadStatus Status, long CompletedBytes, string? Error, bool FromLocalClientCache = false)
{
    public static DownloadResult Downloaded(long completedBytes, bool fromLocalClientCache = false) =>
        new(DownloadStatus.Downloaded, completedBytes, null, fromLocalClientCache);
    public static DownloadResult Skipped(long completedBytes) => new(DownloadStatus.Skipped, completedBytes, null);
    public static DownloadResult Failed(string error) => new(DownloadStatus.Failed, 0, error);
}

internal readonly record struct DownloadFailure(BundleDownloadItem Item, string Error);
internal readonly record struct DownloadSummary(int Downloaded, int ReusedLocal, int Skipped, int Failed);
