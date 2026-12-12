using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace DotAbyssClient;

internal static class CatalogWriter
{
    private static readonly JsonSerializerOptions PrettyJsonOptions = new()
    {
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    private static readonly JsonSerializerOptions CompactIndexJsonOptions = new()
    {
        WriteIndented = false,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DictionaryKeyPolicy = null,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static void WriteSummary(CatalogFile catalog, string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        var bundleCount = catalog.Locations.Count(AssetManager.IsBundleLocation);
        var summary = new
        {
            source = NormalizePath(catalog.SourcePath),
            sourceLength = catalog.SourceLength,
            magic = catalog.Header.Magic,
            version = catalog.Header.Version,
            buildResultHash = catalog.BuildResultHash,
            keyCount = catalog.Keys.Count,
            locationCount = catalog.Locations.Count,
            bundleLocationCount = bundleCount,
            resourceProviders = catalog.ResourceProviders
        };

        WriteTextAtomically(path, JsonSerializer.Serialize(summary, PrettyJsonOptions));
    }

    public static void WriteJson(CatalogFile catalog, string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);

        var locationsByOffset = catalog.Locations.ToDictionary(l => l.Offset);
        var dump = new CatalogDump
        {
            Source = NormalizePath(catalog.SourcePath),
            SourceLength = catalog.SourceLength,
            Magic = catalog.Header.Magic,
            Version = catalog.Header.Version,
            BuildResultHash = catalog.BuildResultHash,
            InstanceProvider = catalog.InstanceProvider,
            SceneProvider = catalog.SceneProvider,
            ResourceProviders = catalog.ResourceProviders,
            KeyCount = catalog.Keys.Count,
            LocationCount = catalog.Locations.Count,
            Keys = catalog.Keys.Select(k => new CatalogKeyDump
            {
                Key = k.KeyDisplay,
                KeyType = k.KeyType,
                KeyValue = ValueFormatter.ToJsonValue(k.Key),
                LocationOffsets = k.LocationOffsets,
                PrimaryKeys = k.PrimaryKeys
            }).ToList(),
            Locations = catalog.Locations
                .OrderBy(l => l.Offset)
                .Select(l => new CatalogLocationDump
                {
                    Offset = l.Offset,
                    PrimaryKey = l.PrimaryKey,
                    ResourceType = l.ResourceType,
                    ProviderId = l.ProviderId,
                    InternalId = l.InternalId,
                    Data = ValueFormatter.ToJsonValue(l.Data),
                    DependencyHashCode = l.DependencyHashCode,
                    DependencyOffsets = l.DependencyOffsets,
                    Dependencies = l.DependencyOffsets
                        .Select(o => locationsByOffset.TryGetValue(o, out var dep) ? dep.PrimaryKey ?? $"@0x{o:X8}" : $"@0x{o:X8}")
                        .ToList()
                }).ToList()
        };

        WriteTextAtomically(path, JsonSerializer.Serialize(dump, PrettyJsonOptions));
    }

    public static CatalogIndex WriteCatalogIndex(
        CatalogFile catalog,
        AssetProfile profile,
        string assetVersion,
        string catalogHash,
        string baseUrl,
        bool includeLocal,
        string path)
    {
        var normalizedBaseUrl = AssetProfile.EnsureTrailingSlash(baseUrl);
        var locationsByOffset = catalog.Locations.ToDictionary(l => l.Offset);

        // 1. Collect unique downloadable bundles (sorted deterministically by remoteRelativePath)
        var rawBundlesByRelPath = new Dictionary<string, BundleAccumulator>(StringComparer.OrdinalIgnoreCase);
        foreach (var location in catalog.Locations)
        {
            if (!AssetManager.IsBundleLocation(location))
                continue;
            if (!includeLocal && AssetManager.IsLocalLoadPath(location.InternalId))
                continue;

            var remoteRelativePath = AssetManager.GetRelativePathFromInternalId(location.InternalId);
            if (string.IsNullOrWhiteSpace(remoteRelativePath))
                continue;

            var data = location.Data as AssetBundleRequestOptionsDump;
            var effectiveHash = BundlePathMapper.ResolveEffectiveHash(data?.Hash, remoteRelativePath);

            if (!rawBundlesByRelPath.TryGetValue(remoteRelativePath, out var acc))
            {
                acc = new BundleAccumulator
                {
                    RemoteRelativePath = remoteRelativePath,
                    BundleName = data?.BundleName ?? string.Empty,
                    Url = AssetManager.CombineUrl(normalizedBaseUrl, remoteRelativePath),
                    Hash = effectiveHash,
                    Crc = data?.Crc ?? 0,
                    Size = data?.BundleSize ?? 0,
                    ProviderId = location.ProviderId ?? string.Empty
                };
                rawBundlesByRelPath.Add(remoteRelativePath, acc);
            }
            else
            {
                acc.Size = Math.Max(acc.Size, data?.BundleSize ?? 0);
                if (string.IsNullOrWhiteSpace(acc.BundleName) && !string.IsNullOrWhiteSpace(data?.BundleName))
                    acc.BundleName = data.BundleName;
                if (acc.Crc == 0 && (data?.Crc ?? 0) != 0)
                    acc.Crc = data!.Crc;
            }

            acc.LocationOffsets.Add(location.Offset);
            if (!string.IsNullOrWhiteSpace(location.PrimaryKey))
                acc.PrimaryKeys.Add(location.PrimaryKey);
        }

        var orderedAccumulators = rawBundlesByRelPath.Values
            .OrderBy(a => a.RemoteRelativePath, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var offsetToBundleId = new Dictionary<uint, int>();
        var depsByBundleId = new HashSet<int>[orderedAccumulators.Count];
        for (var id = 0; id < orderedAccumulators.Count; id++)
        {
            depsByBundleId[id] = new HashSet<int>();
            foreach (var offset in orderedAccumulators[id].LocationOffsets)
                offsetToBundleId[offset] = id;
        }

        var keys = new Dictionary<string, int>(StringComparer.Ordinal);
        var rawKeyDeps = new Dictionary<string, HashSet<int>>(StringComparer.Ordinal);

        // 2. Walk all locations:
        //    - Bundle locations map their PrimaryKey to their own bundleId (and record any direct bundle DependencyOffsets).
        //    - Asset locations have DependencyOffsets[0] = owning bundle and DependencyOffsets[1..] = dependency bundles.
        foreach (var location in catalog.Locations)
        {
            if (AssetManager.IsBundleLocation(location))
            {
                if (!offsetToBundleId.TryGetValue(location.Offset, out var selfBundleId))
                    continue;

                if (!string.IsNullOrWhiteSpace(location.PrimaryKey))
                    keys.TryAdd(location.PrimaryKey, selfBundleId);

                foreach (var depOffset in location.DependencyOffsets)
                {
                    if (offsetToBundleId.TryGetValue(depOffset, out var depId) && depId != selfBundleId)
                        depsByBundleId[selfBundleId].Add(depId);
                }

                continue;
            }

            if (location.DependencyOffsets.Count == 0)
                continue;

            if (!offsetToBundleId.TryGetValue(location.DependencyOffsets[0], out var hostBundleId))
                continue;

            HashSet<int>? pkDeps = null;
            if (!string.IsNullOrWhiteSpace(location.PrimaryKey))
            {
                keys.TryAdd(location.PrimaryKey, hostBundleId);
                if (location.DependencyOffsets.Count > 1 && !rawKeyDeps.TryGetValue(location.PrimaryKey, out pkDeps))
                {
                    pkDeps = new HashSet<int>();
                    rawKeyDeps[location.PrimaryKey] = pkDeps;
                }
            }

            for (var i = 1; i < location.DependencyOffsets.Count; i++)
            {
                if (offsetToBundleId.TryGetValue(location.DependencyOffsets[i], out var depBundleId)
                    && depBundleId != hostBundleId)
                {
                    depsByBundleId[hostBundleId].Add(depBundleId);
                    pkDeps?.Add(depBundleId);
                }
            }
        }

        // 3. Walk Catalog.Keys (covers all string keys including 32-hex Unity Asset GUIDs for .awb & assets,
        //    while skipping multi-bundle Addressables labels).
        foreach (var catalogKey in catalog.Keys)
        {
            if (catalogKey.Key is not string keyString || string.IsNullOrWhiteSpace(keyString))
                continue;
            if (keys.ContainsKey(keyString))
                continue;

            int? uniqueBundleId = null;
            var ambiguous = false;
            HashSet<int>? keyDepSet = null;
            foreach (var locOffset in catalogKey.LocationOffsets)
            {
                int resolvedId;
                if (offsetToBundleId.TryGetValue(locOffset, out var directBundleId))
                {
                    resolvedId = directBundleId;
                }
                else if (locationsByOffset.TryGetValue(locOffset, out var targetLocation)
                    && targetLocation.DependencyOffsets.Count > 0
                    && offsetToBundleId.TryGetValue(targetLocation.DependencyOffsets[0], out var ownerBundleId))
                {
                    resolvedId = ownerBundleId;
                    for (var i = 1; i < targetLocation.DependencyOffsets.Count; i++)
                    {
                        if (offsetToBundleId.TryGetValue(targetLocation.DependencyOffsets[i], out var depBId) && depBId != ownerBundleId)
                        {
                            keyDepSet ??= new HashSet<int>();
                            keyDepSet.Add(depBId);
                        }
                    }
                }
                else
                {
                    continue;
                }

                if (uniqueBundleId is null)
                {
                    uniqueBundleId = resolvedId;
                }
                else if (uniqueBundleId.Value != resolvedId)
                {
                    ambiguous = true;
                    break;
                }
            }

            if (!ambiguous && uniqueBundleId is { } finalBundleId)
            {
                keys.TryAdd(keyString, finalBundleId);
                if (keyDepSet is { Count: > 0 })
                    rawKeyDeps[keyString] = keyDepSet;
            }
        }

        // 4. Materialize bundle entries
        var bundleEntries = new List<CatalogIndexBundle>(orderedAccumulators.Count);
        for (var id = 0; id < orderedAccumulators.Count; id++)
        {
            var acc = orderedAccumulators[id];
            var sortedDeps = depsByBundleId[id].OrderBy(d => d).ToArray();

            bundleEntries.Add(new CatalogIndexBundle
            {
                Id = id,
                BundleName = acc.BundleName,
                RemoteRelativePath = acc.RemoteRelativePath,
                Url = acc.Url,
                Hash = acc.Hash,
                Crc = acc.Crc,
                Size = acc.Size,
                ProviderId = acc.ProviderId,
                Deps = sortedDeps
            });

            foreach (var pk in acc.PrimaryKeys)
                keys.TryAdd(pk, id);

            keys.TryAdd(acc.RemoteRelativePath, id);
        }

        // Only emit keyDeps entries where an asset's specific deps are a strict subset of its shared bundle's deps.
        var keyDeps = new Dictionary<string, int[]>(StringComparer.Ordinal);
        foreach (var (k, depSet) in rawKeyDeps)
        {
            if (depSet.Count > 0 && keys.TryGetValue(k, out var ownerId) && depSet.Count < bundleEntries[ownerId].Deps.Length)
                keyDeps[k] = depSet.OrderBy(d => d).ToArray();
        }

        var index = new CatalogIndex
        {
            Profile = profile.Name,
            AssetVersion = assetVersion,
            CatalogHash = catalogHash,
            BaseUrl = normalizedBaseUrl,
            Bundles = bundleEntries,
            Keys = keys,
            KeyDeps = keyDeps.Count > 0 ? keyDeps : null
        };

        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        var tmpPath = fullPath + ".tmp";
        using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None, 1024 * 1024, FileOptions.SequentialScan))
        {
            JsonSerializer.Serialize(fs, index, CompactIndexJsonOptions);
        }

        if (File.Exists(fullPath))
            File.Delete(fullPath);
        File.Move(tmpPath, fullPath);

        return index;
    }

    private static void WriteTextAtomically(string path, string content)
    {
        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        var tmpPath = fullPath + ".tmp";
        File.WriteAllText(tmpPath, content, new UTF8Encoding(false));
        if (File.Exists(fullPath))
            File.Delete(fullPath);
        File.Move(tmpPath, fullPath);
    }

    private static string NormalizePath(string path)
    {
        return path.Replace('\\', '/');
    }

    private sealed class BundleAccumulator
    {
        public required string RemoteRelativePath { get; init; }
        public required string BundleName { get; set; }
        public required string Url { get; init; }
        public required string Hash { get; init; }
        public uint Crc { get; set; }
        public long Size { get; set; }
        public required string ProviderId { get; init; }
        public List<uint> LocationOffsets { get; } = new();
        public List<string> PrimaryKeys { get; } = new();
    }
}

internal sealed class CatalogIndex
{
    public required string Profile { get; init; }
    public required string AssetVersion { get; init; }
    public required string CatalogHash { get; init; }
    public required string BaseUrl { get; init; }
    public required List<CatalogIndexBundle> Bundles { get; init; }
    public required Dictionary<string, int> Keys { get; init; }
    public Dictionary<string, int[]>? KeyDeps { get; init; }
}

internal sealed class CatalogIndexBundle
{
    public int Id { get; init; }
    public required string BundleName { get; init; }
    public required string RemoteRelativePath { get; init; }
    public required string Url { get; init; }
    public required string Hash { get; init; }
    public uint Crc { get; init; }
    public long Size { get; init; }
    public required string ProviderId { get; init; }
    public required int[] Deps { get; init; }
}

internal sealed class CatalogDump
{
    public string? Source { get; init; }
    public int SourceLength { get; init; }
    public int Magic { get; init; }
    public int Version { get; init; }
    public string? BuildResultHash { get; init; }
    public ObjectInitializationDataDump? InstanceProvider { get; init; }
    public ObjectInitializationDataDump? SceneProvider { get; init; }
    public List<ObjectInitializationDataDump> ResourceProviders { get; init; } = new();
    public int KeyCount { get; init; }
    public int LocationCount { get; init; }
    public List<CatalogKeyDump> Keys { get; init; } = new();
    public List<CatalogLocationDump> Locations { get; init; } = new();
}

internal sealed class CatalogKeyDump
{
    public string? Key { get; init; }
    public string? KeyType { get; init; }
    public object? KeyValue { get; init; }
    public List<uint> LocationOffsets { get; init; } = new();
    public List<string> PrimaryKeys { get; init; } = new();
}

internal sealed class CatalogLocationDump
{
    public uint Offset { get; init; }
    public string? PrimaryKey { get; init; }
    public TypeRef? ResourceType { get; init; }
    public string? ProviderId { get; init; }
    public string? InternalId { get; init; }
    public object? Data { get; init; }
    public int DependencyHashCode { get; init; }
    public List<uint> DependencyOffsets { get; init; } = new();
    public List<string> Dependencies { get; init; } = new();
}
