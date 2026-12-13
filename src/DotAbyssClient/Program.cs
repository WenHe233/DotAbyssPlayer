using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace DotAbyssClient;

internal static class Program
{
    public static async Task<int> Main(string[] args)
    {
        try
        {
            var options = AppOptions.Parse(args);
            if (options.ShowHelp)
            {
                AppOptions.PrintUsage();
                return 0;
            }

            return options.Command switch
            {
                AppCommand.SyncMeta => await RunSyncMetaAsync(options),
                AppCommand.CheckMeta => await RunCheckMetaAsync(options),
                AppCommand.Download => await RunDownloadAsync(options),
                _ => throw new ArgumentOutOfRangeException(nameof(options.Command))
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            Console.Error.WriteLine(ex.StackTrace);
            return 1;
        }
    }

    private static async Task<int> RunCheckMetaAsync(AppOptions options)
    {
        var profile = AssetProfile.FromName(options.ProfileName);
        using var client = new DotAbyssClient(options.AppKey);

        MaintenanceResponse maintenance;
        var originalOut = Console.Out;
        try
        {
            // Keep stdout/stderr clean so stdout contains strictly the single-line JSON output.
            Console.SetOut(TextWriter.Null);
            maintenance = await client.GetMaintenanceAsync(profile, options.AppVersion, options.AppHash);
        }
        finally
        {
            Console.SetOut(originalOut);
        }

        var assetVersion = !string.IsNullOrWhiteSpace(options.Version)
            ? options.Version
            : maintenance.GetVersion(profile.AssetVersionKey);
        var masterVersion = !string.IsNullOrWhiteSpace(options.MasterVersion)
            ? options.MasterVersion
            : maintenance.GetMasterVersion();

        var statusRaw = ReadJsonNodeAsString(maintenance.Raw["status"]).Trim();
        var status = string.IsNullOrEmpty(statusRaw) ? "OK" : statusRaw;
        var maintType = ReadJsonNodeAsString(maintenance.Raw["contents"]?["maintenance_type"]).Trim();
        var hasMaintType = !string.IsNullOrWhiteSpace(maintType)
            && !string.Equals(maintType, "0", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(maintType, "false", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(maintType, "null", StringComparison.OrdinalIgnoreCase);
        var isMaintenance = !string.Equals(status, "OK", StringComparison.OrdinalIgnoreCase) || hasMaintType;

        var payload = new
        {
            profile = profile.Name,
            assetVersionKey = profile.AssetVersionKey,
            assetVersion,
            masterVersion,
            isMaintenance,
            checkedAt = DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture)
        };

        var jsonLine = JsonSerializer.Serialize(payload, JsonOptions.Compact);
        var jsonBytes = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(jsonLine + "\n");
        await using var stdout = Console.OpenStandardOutput();
        await stdout.WriteAsync(jsonBytes);
        await stdout.FlushAsync();
        return 0;
    }

    private static string ReadJsonNodeAsString(JsonNode? node)
    {
        if (node is null)
            return string.Empty;
        if (node is JsonValue jv)
        {
            if (jv.TryGetValue<string>(out var s))
                return s ?? string.Empty;
            return jv.ToJsonString();
        }
        return node.ToJsonString();
    }

    private static async Task<int> RunSyncMetaAsync(AppOptions options)
    {
        var profile = AssetProfile.FromName(options.ProfileName);
        var metaDir = Path.GetFullPath(options.OutputDirectory ?? Path.Combine("workspace", "meta"));
        var catalogCacheDir = Path.GetFullPath(options.CatalogDirectory ?? Path.Combine(metaDir, "_catalog"));
        Directory.CreateDirectory(metaDir);
        Directory.CreateDirectory(catalogCacheDir);

        using var client = new DotAbyssClient(options.AppKey);
        var maintenance = await client.GetMaintenanceAsync(profile, options.AppVersion, options.AppHash);

        var assetVersion = !string.IsNullOrWhiteSpace(options.Version)
            ? options.Version
            : maintenance.GetVersion(profile.AssetVersionKey);
        var masterVersion = !string.IsNullOrWhiteSpace(options.MasterVersion)
            ? options.MasterVersion
            : maintenance.GetMasterVersion();

        Console.WriteLine($"Profile: {profile.Name}");
        Console.WriteLine($"Resolved {profile.AssetVersionKey}: {assetVersion}");
        Console.WriteLine($"Resolved masterVersion (resource): {masterVersion}");
        Console.WriteLine($"Local client mode: {(options.NoLocalClient ? "disabled (--no-local-client)" : options.ClientDirectory)}");

        // 1. Write maintenance.json
        var maintenancePath = Path.Combine(metaDir, "maintenance.json");
        var enrichedMaintenance = maintenance.BuildEnrichedJson(profile.Name, profile.AssetVersionKey, assetVersion, masterVersion);
        await WriteUtf8FileAtomicallyAsync(
            maintenancePath,
            JsonSerializer.Serialize(enrichedMaintenance, JsonOptions.Pretty));

        // 2. Fetch or reuse catalog_1.bin -> parse -> write catalog_index.json
        var catalogInfo = await client.FetchCatalogAsync(
            profile,
            assetVersion,
            catalogCacheDir,
            options.CatalogName,
            options.OverwriteCatalog,
            allowLocalClientCache: !options.NoLocalClient);

        Console.WriteLine($"Parsing catalog ({catalogInfo.Source}): {catalogInfo.CatalogPath}");
        var catalog = CatalogParser.Parse(catalogInfo.CatalogPath);
        var catalogIndexPath = Path.Combine(metaDir, "catalog_index.json");
        var catalogIndex = CatalogWriter.WriteCatalogIndex(
            catalog,
            profile,
            assetVersion,
            catalogInfo.Hash,
            catalogInfo.BaseUrl,
            options.IncludeLocal,
            catalogIndexPath);

        if (options.WriteCatalogJson)
            CatalogWriter.WriteJson(catalog, Path.Combine(catalogCacheDir, $"{options.CatalogName}.extracted.json"));

        // 3. Sync masterdata.msgpack (local DownloadCache exact match first, online CDN fallback)
        var masterDataPath = Path.Combine(metaDir, "masterdata.msgpack");
        var masterResult = await client.SyncMasterDataAsync(
            profile,
            masterVersion,
            masterDataPath,
            options.AppHash,
            allowLocalClientCache: !options.NoLocalClient,
            overwrite: true);

        Console.WriteLine($"Wrote maintenance.json: {maintenancePath}");
        Console.WriteLine($"Wrote catalog_index.json: {catalogIndexPath} (bundles={catalogIndex.Bundles.Count}, keys={catalogIndex.Keys.Count})");
        Console.WriteLine($"Wrote masterdata.msgpack: {masterResult.OutputPath} ({Format.Bytes(masterResult.ByteLength)}, source={masterResult.Source})");
        return 0;
    }

    private static async Task<int> RunDownloadAsync(AppOptions options)
    {
        var profile = AssetProfile.FromName(options.ProfileName);
        var outputRoot = options.OutputDirectory ?? Path.Combine("workspace", "bundles", profile.Name);
        var catalogDir = options.CatalogDirectory ?? Path.Combine(outputRoot, "_catalog");

        using var client = new DotAbyssClient(options.AppKey);
        var version = options.Version;
        if (string.IsNullOrWhiteSpace(version))
        {
            var maintenance = await client.GetMaintenanceAsync(profile, options.AppVersion, options.AppHash);
            version = maintenance.GetVersion(profile.AssetVersionKey);
            var masterVersion = maintenance.GetMasterVersion();
            Console.WriteLine($"Resolved {profile.AssetVersionKey}: {version} (masterVersion={masterVersion})");
            Directory.CreateDirectory(catalogDir);
            var enriched = maintenance.BuildEnrichedJson(profile.Name, profile.AssetVersionKey, version, masterVersion);
            await WriteUtf8FileAtomicallyAsync(
                Path.Combine(catalogDir, "maintenance.json"),
                JsonSerializer.Serialize(enriched, JsonOptions.Pretty));
        }

        var baseUrl = profile.BuildAddressablesBaseUrl(version);
        var catalogInfo = await client.FetchCatalogAsync(
            profile,
            version,
            catalogDir,
            options.CatalogName,
            options.OverwriteCatalog,
            allowLocalClientCache: !options.NoLocalClient);

        Console.WriteLine($"Reading catalog ({catalogInfo.Source}): {catalogInfo.CatalogPath}");
        var catalog = CatalogParser.Parse(catalogInfo.CatalogPath);
        CatalogWriter.WriteSummary(catalog, Path.Combine(catalogDir, $"{options.CatalogName}.summary.json"));
        CatalogWriter.WriteCatalogIndex(
            catalog,
            profile,
            version,
            catalogInfo.Hash,
            baseUrl,
            options.IncludeLocal,
            Path.Combine(catalogDir, "catalog_index.json"));
        if (options.WriteCatalogJson)
            CatalogWriter.WriteJson(catalog, Path.Combine(catalogDir, $"{options.CatalogName}.extracted.json"));

        var manager = new AssetManager(new AssetDownloadSettings
        {
            OutputDirectory = outputRoot,
            ClientDirectory = options.ClientDirectory,
            AllowLocalClientCache = !options.NoLocalClient,
            ParallelDownloads = options.ParallelDownloads,
            Retries = options.Retries,
            Overwrite = options.OverwriteBundles,
            IncludeLocal = options.IncludeLocal
        });

        var bundles = manager.BuildBundleList(catalog, baseUrl);
        if (options.Limit is { } limit && limit < bundles.Count)
            bundles = bundles.Take(limit).ToList();

        Directory.CreateDirectory(outputRoot);
        var manifestPath = Path.Combine(outputRoot, "download_manifest.tsv");
        AssetManager.WriteManifest(bundles, manifestPath);

        var totalBytes = bundles.Sum(b => b.ExpectedSize);
        Console.WriteLine($"Profile: {profile.Name}");
        Console.WriteLine($"Base URL: {baseUrl}");
        Console.WriteLine($"Catalog hash: {catalogInfo.Hash}");
        Console.WriteLine($"Bundles: {bundles.Count.ToString(CultureInfo.InvariantCulture)}");
        Console.WriteLine($"Expected size: {Format.Bytes(totalBytes)}");
        Console.WriteLine($"Output (CAS): {outputRoot}");
        Console.WriteLine($"Manifest: {manifestPath}");

        if (options.DryRun)
            return 0;

        var summary = await manager.DownloadAsync(bundles);
        Console.WriteLine($"Downloaded: {summary.Downloaded.ToString(CultureInfo.InvariantCulture)} (reused local cache: {summary.ReusedLocal.ToString(CultureInfo.InvariantCulture)})");
        Console.WriteLine($"Skipped: {summary.Skipped.ToString(CultureInfo.InvariantCulture)}");
        Console.WriteLine($"Failed: {summary.Failed.ToString(CultureInfo.InvariantCulture)}");
        if (summary.Failed > 0)
            Console.WriteLine($"Failures: {Path.Combine(outputRoot, "download_failures.tsv")}");

        return summary.Failed == 0 ? 0 : 1;
    }

    private static async Task WriteUtf8FileAtomicallyAsync(string path, string content)
    {
        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        var tmpPath = fullPath + ".tmp";
        await File.WriteAllTextAsync(tmpPath, content, new UTF8Encoding(false));
        if (File.Exists(fullPath))
            File.Delete(fullPath);
        File.Move(tmpPath, fullPath);
    }
}

internal enum AppCommand
{
    Download,
    SyncMeta,
    CheckMeta
}

internal sealed class AppOptions
{
    public AppCommand Command { get; private set; } = AppCommand.Download;
    public string ProfileName { get; private set; } = AssetProfile.DefaultProfileName;
    public string AppVersion { get; private set; } = DotAbyssClient.DefaultAppVersion;
    public string AppHash { get; private set; } = DotAbyssClient.DefaultAppHash;
    public string AppKey { get; private set; } = DotAbyssClient.DefaultAppKey;
    public string ClientDirectory { get; private set; } = DotAbyssClient.GetDefaultClientDirectory();
    public bool NoLocalClient { get; private set; }
    public string? Version { get; private set; }
    public string? MasterVersion { get; private set; }
    public string? OutputDirectory { get; private set; }
    public string? CatalogDirectory { get; private set; }
    public string CatalogName { get; private set; } = "catalog_1";
    public int ParallelDownloads { get; private set; } = 8;
    public int Retries { get; private set; } = 3;
    public int? Limit { get; private set; }
    public bool DryRun { get; private set; }
    public bool OverwriteCatalog { get; private set; }
    public bool OverwriteBundles { get; private set; }
    public bool IncludeLocal { get; private set; }
    public bool WriteCatalogJson { get; private set; }
    public bool ShowHelp { get; private set; }

    public static AppOptions Parse(string[] args)
    {
        var options = new AppOptions();
        var start = 0;

        if (args.Length > 0 && !args[0].StartsWith("-", StringComparison.Ordinal))
        {
            if (string.Equals(args[0], "download", StringComparison.OrdinalIgnoreCase))
            {
                options.Command = AppCommand.Download;
                start = 1;
            }
            else if (string.Equals(args[0], "sync-meta", StringComparison.OrdinalIgnoreCase))
            {
                options.Command = AppCommand.SyncMeta;
                start = 1;
            }
            else if (string.Equals(args[0], "check-meta", StringComparison.OrdinalIgnoreCase))
            {
                options.Command = AppCommand.CheckMeta;
                start = 1;
            }
            else
            {
                throw new ArgumentException($"Unknown subcommand: {args[0]}. Expected 'sync-meta', 'check-meta', or 'download'.");
            }
        }

        for (var i = start; i < args.Length; i++)
        {
            var arg = args[i];
            switch (arg)
            {
                case "-h":
                case "--help":
                    options.ShowHelp = true;
                    break;
                case "--profile":
                    options.ProfileName = RequireValue(arg, args, ref i);
                    break;
                case "--app-version":
                    options.AppVersion = RequireValue(arg, args, ref i);
                    break;
                case "--app-hash":
                    options.AppHash = RequireValue(arg, args, ref i);
                    break;
                case "--app-key":
                    options.AppKey = RequireValue(arg, args, ref i);
                    break;
                case "--client-dir":
                    options.ClientDirectory = RequireValue(arg, args, ref i);
                    break;
                case "--no-local-client":
                    options.NoLocalClient = true;
                    break;
                case "--version":
                    options.Version = RequireValue(arg, args, ref i);
                    break;
                case "--master-version":
                    options.MasterVersion = RequireValue(arg, args, ref i);
                    break;
                case "-o":
                case "--out":
                    options.OutputDirectory = RequireValue(arg, args, ref i);
                    break;
                case "--catalog-dir":
                    options.CatalogDirectory = RequireValue(arg, args, ref i);
                    break;
                case "--catalog-name":
                case "--name":
                    options.CatalogName = RequireValue(arg, args, ref i);
                    break;
                case "--parallel":
                    options.ParallelDownloads = RequirePositiveInt(arg, args, ref i);
                    break;
                case "--retries":
                    options.Retries = RequireNonNegativeInt(arg, args, ref i);
                    break;
                case "--limit":
                    options.Limit = RequirePositiveInt(arg, args, ref i);
                    break;
                case "--dry-run":
                    options.DryRun = true;
                    break;
                case "--overwrite-catalog":
                    options.OverwriteCatalog = true;
                    break;
                case "--overwrite":
                case "--overwrite-bundles":
                    options.OverwriteBundles = true;
                    break;
                case "--include-local":
                    options.IncludeLocal = true;
                    break;
                case "--write-catalog-json":
                    options.WriteCatalogJson = true;
                    break;
                default:
                    throw new ArgumentException($"Unknown option: {arg}");
            }
        }

        if (string.IsNullOrWhiteSpace(options.CatalogName))
            throw new ArgumentException("Catalog name cannot be empty.");
        return options;
    }

    public static void PrintUsage()
    {
        Console.WriteLine("Usage:");
        Console.WriteLine("  dotnet run --project src/DotAbyssClient -- sync-meta --profile windows-dmm-r18 --out workspace/meta");
        Console.WriteLine("  dotnet run --project src/DotAbyssClient -- check-meta --profile windows-dmm-r18");
        Console.WriteLine("  dotnet run --project src/DotAbyssClient -- download --profile windows-dmm-r18 -o workspace/data");
        Console.WriteLine();
        Console.WriteLine("Options:");
        Console.WriteLine($"  --profile <name>        {string.Join(", ", AssetProfile.SupportedNames)} (default: {AssetProfile.DefaultProfileName})");
        Console.WriteLine($"  --app-version <ver>     App version for maintenance lookup (default: {DotAbyssClient.DefaultAppVersion})");
        Console.WriteLine("  --app-hash <hash>       Client build hash for maintenance & masterdata requests");
        Console.WriteLine("  --app-key <key>         OlgBaseApi_AppKey override");
        Console.WriteLine("  --client-dir <dir>      Local game client directory (default: ~/dotabyss_x_cl)");
        Console.WriteLine("  --no-local-client       Disable local client & LocalLow cache reuse (pure online CDN mode)");
        Console.WriteLine("  --version <n>           Asset version override");
        Console.WriteLine("  --master-version <n>    MasterData resource version override");
        Console.WriteLine("  -o, --out <dir>         Output directory (<meta_dir> for sync-meta, CAS root for download)");
        Console.WriteLine("  --catalog-dir <dir>     Catalog cache directory (default: <out>/_catalog)");
        Console.WriteLine("  --parallel <n>          Concurrent bundle downloads (default: 8)");
        Console.WriteLine("  --retries <n>           Retries per file (default: 3)");
        Console.WriteLine("  --dry-run               Fetch/parse catalog and write manifest without downloading bundles");
        Console.WriteLine("  --limit <n>             Download only first n bundles");
        Console.WriteLine("  --overwrite-catalog     Redownload catalog even when cached");
        Console.WriteLine("  --overwrite             Redownload complete bundle files");
        Console.WriteLine("  --write-catalog-json    Also write a full extracted catalog JSON");
    }

    private static string RequireValue(string arg, string[] args, ref int index)
    {
        if (++index >= args.Length || string.IsNullOrWhiteSpace(args[index]))
            throw new ArgumentException($"{arg} requires a value.");
        return args[index];
    }

    private static int RequirePositiveInt(string arg, string[] args, ref int index)
    {
        var value = RequireValue(arg, args, ref index);
        if (!int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var result) || result < 1)
            throw new ArgumentException($"{arg} requires a positive integer.");
        return result;
    }

    private static int RequireNonNegativeInt(string arg, string[] args, ref int index)
    {
        var value = RequireValue(arg, args, ref index);
        if (!int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var result) || result < 0)
            throw new ArgumentException($"{arg} requires a non-negative integer.");
        return result;
    }
}

internal static class Format
{
    public static string Bytes(long bytes)
    {
        string[] units = { "B", "KiB", "MiB", "GiB", "TiB" };
        var value = (double)bytes;
        var unit = 0;
        while (value >= 1024 && unit < units.Length - 1)
        {
            value /= 1024;
            unit++;
        }

        return string.Create(CultureInfo.InvariantCulture, $"{value:0.##} {units[unit]}");
    }
}

internal static class JsonOptions
{
    public static readonly JsonSerializerOptions Pretty = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static readonly JsonSerializerOptions Compact = new()
    {
        WriteIndented = false,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };
}
