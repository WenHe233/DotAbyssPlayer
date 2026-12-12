using System.Buffers.Binary;
using System.Globalization;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Web;

namespace DotAbyssClient;

internal sealed class DotAbyssClient : IDisposable
{
    public const string DefaultAppVersion = "1.19.0";
    public const string DefaultAppHash = "KijXaYAbV4ztZhKW9RMJpKQSH8rdhGWh";
    public const string DefaultAppKey = "base64:b5RHgCQ66Glhlru9WV5Koc5SulPDiWZ44K0+dCeVTn0=";

    private const int AddressablesCatalogMagic = 233015618;
    private const string SecureUrlKey = "ulTn7l2O7kctUTYkI0qsM9YuEnrj6isy";
    private const int SecureUrlExpireSeconds = 600;
    private const string MasterEnvironmentName = "production";

    private readonly HttpClient _httpClient;
    private readonly byte[] _appKeyBytes;

    public DotAbyssClient(string appKey = DefaultAppKey)
    {
        _appKeyBytes = DecodeAppKey(appKey);
        _httpClient = new HttpClient(CreateTls12Handler(16))
        {
            Timeout = TimeSpan.FromMinutes(10)
        };
        _httpClient.DefaultRequestHeaders.UserAgent.ParseAdd("DotAbyssClient/1.0");
        _httpClient.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    }

    public static SocketsHttpHandler CreateTls12Handler(int maxConnectionsPerServer)
    {
        return new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(10),
            MaxConnectionsPerServer = Math.Max(maxConnectionsPerServer, 2),
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
            SslOptions = new SslClientAuthenticationOptions
            {
                EnabledSslProtocols = SslProtocols.Tls12
            }
        };
    }

    public static string GetDefaultClientDirectory()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "dotabyss_x_cl");
    }

    public async Task<MaintenanceResponse> GetMaintenanceAsync(
        AssetProfile profile,
        string appVersion,
        string? appHash = DefaultAppHash,
        CancellationToken cancellationToken = default)
    {
        var url = profile.ApiRoot + "maintenance?app_version=" + Uri.EscapeDataString(appVersion);
        if (!string.IsNullOrWhiteSpace(appHash))
            url += "&hash=" + Uri.EscapeDataString(appHash);

        Console.WriteLine($"GET {url}");
        using var response = await _httpClient.GetAsync(url, cancellationToken);
        var bytes = await response.Content.ReadAsByteArrayAsync(cancellationToken);
        response.EnsureSuccessStatusCode();

        var jsonBytes = TryParseJsonObject(bytes, out var directJson)
            ? bytes
            : DecryptApiBody(bytes, GetRequiredHeader(response, "X-Olg-Session"));

        var raw = directJson ?? JsonNode.Parse(jsonBytes) as JsonObject
            ?? throw new InvalidDataException("Maintenance response was not a JSON object.");
        return new MaintenanceResponse(raw);
    }

    public async Task<CatalogFetchResult> FetchCatalogAsync(
        AssetProfile profile,
        string version,
        string outputDirectory,
        string catalogName,
        bool overwrite,
        bool allowLocalClientCache = true,
        CancellationToken cancellationToken = default)
    {
        Directory.CreateDirectory(outputDirectory);

        var hashUrl = profile.BuildCatalogUrl(version, catalogName, ".hash");
        var binUrl = profile.BuildCatalogUrl(version, catalogName, ".bin");
        var hashPath = Path.Combine(outputDirectory, catalogName + ".hash");
        var binPath = Path.Combine(outputDirectory, catalogName + ".bin");

        Console.WriteLine($"Catalog hash URL: {hashUrl}");
        Console.WriteLine($"Catalog bin URL: {binUrl}");

        string? cachedHash = File.Exists(hashPath)
            ? (await File.ReadAllTextAsync(hashPath, cancellationToken)).Trim()
            : null;

        string remoteHash;
        try
        {
            // Fetch the 32-byte remote hash over TLS 1.2 so hotfixes are detected while still reusing matching .bin caches.
            remoteHash = (await DownloadStringAsync(hashUrl, cancellationToken)).Trim();
            await File.WriteAllTextAsync(hashPath, remoteHash, new UTF8Encoding(false), cancellationToken);
        }
        catch (Exception) when (!overwrite && !string.IsNullOrWhiteSpace(cachedHash) && File.Exists(binPath) && HasValidCatalogMagic(binPath))
        {
            Console.WriteLine($"Offline fallback to existing catalog ({cachedHash}): {binPath}");
            return new CatalogFetchResult(binPath, hashPath, cachedHash, profile.BuildAddressablesBaseUrl(version), "output_cache_offline");
        }

        if (!overwrite
            && string.Equals(cachedHash, remoteHash, StringComparison.OrdinalIgnoreCase)
            && File.Exists(binPath)
            && HasValidCatalogMagic(binPath))
        {
            Console.WriteLine($"Reusing existing catalog bin ({remoteHash}): {binPath}");
            return new CatalogFetchResult(binPath, hashPath, remoteHash, profile.BuildAddressablesBaseUrl(version), "output_cache");
        }

        if (allowLocalClientCache && TryFindLocalAddressablesCatalog(profile, remoteHash, out var localBinPath))
        {
            Console.WriteLine($"Reusing local Addressables catalog ({remoteHash}): {localBinPath}");
            CopyFileAtomically(localBinPath, binPath);
            return new CatalogFetchResult(binPath, hashPath, remoteHash, profile.BuildAddressablesBaseUrl(version), "local_addressables_cache");
        }

        await DownloadFileAsync(binUrl, binPath, cancellationToken);
        if (!HasValidCatalogMagic(binPath))
            throw new InvalidDataException($"Downloaded catalog binary {binPath} does not have expected Addressables magic.");

        return new CatalogFetchResult(binPath, hashPath, remoteHash, profile.BuildAddressablesBaseUrl(version), "remote_cdn");
    }

    public async Task<MasterDataSyncResult> SyncMasterDataAsync(
        AssetProfile profile,
        string masterVersion,
        string outputPath,
        string? appHash = DefaultAppHash,
        bool allowLocalClientCache = true,
        bool overwrite = true,
        CancellationToken cancellationToken = default)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);

        if (!overwrite && File.Exists(outputPath) && IsValidMasterDataMsgPackFile(outputPath, out var existingLen))
        {
            Console.WriteLine($"Skip existing masterdata.msgpack ({Format.Bytes(existingLen)}): {outputPath}");
            return new MasterDataSyncResult(outputPath, existingLen, "output_cache");
        }

        var expectedCacheFileName = ComputeMasterDiskCacheFileName(MasterEnvironmentName, masterVersion);
        string? fallbackLocalCachePath = null;

        if (allowLocalClientCache)
        {
            foreach (var cacheDir in EnumerateLocalLowSubdirectories(profile, "DownloadCache"))
            {
                try
                {
                    var exactCandidate = Path.Combine(cacheDir, expectedCacheFileName);
                    if (File.Exists(exactCandidate) && IsValidMasterDataMsgPackFile(exactCandidate, out var exactLength))
                    {
                        Console.WriteLine($"Reusing exact local MasterData cache ({expectedCacheFileName}, {Format.Bytes(exactLength)}): {exactCandidate}");
                        CopyFileAtomically(exactCandidate, outputPath);
                        return new MasterDataSyncResult(outputPath, exactLength, "local_download_cache_exact");
                    }

                    if (fallbackLocalCachePath == null)
                    {
                        var latestDat = new DirectoryInfo(cacheDir)
                            .EnumerateFiles("*.dat", SearchOption.TopDirectoryOnly)
                            .OrderByDescending(f => f.LastWriteTimeUtc)
                            .FirstOrDefault(f => IsValidMasterDataMsgPackFile(f.FullName, out _));
                        if (latestDat != null)
                            fallbackLocalCachePath = latestDat.FullName;
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // Ignore inaccessible local cache directories (e.g. non-Windows or restricted profiles).
                }
            }
        }

        // Online fetch over TLS 1.2 (supports pure online machines with --no-local-client or outdated local cache)
        Exception? onlineError = null;
        try
        {
            var rawMasterUrl = profile.MasterRoot + Uri.EscapeDataString(masterVersion);
            var signedUrl = BuildSecureMasterUrl(new Uri(rawMasterUrl), SecureUrlKey, SecureUrlExpireSeconds);
            Console.WriteLine($"Fetching online MasterData v{masterVersion} from {profile.MasterRoot}{masterVersion}");

            using var request = new HttpRequestMessage(HttpMethod.Get, signedUrl);
            if (!string.IsNullOrWhiteSpace(appHash))
                request.Headers.TryAddWithoutValidation("x-olg-build-hash", appHash);

            using var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                // Also try unsigned Master URL in case CDN accepts direct path
                using var directReq = new HttpRequestMessage(HttpMethod.Get, rawMasterUrl);
                if (!string.IsNullOrWhiteSpace(appHash))
                    directReq.Headers.TryAddWithoutValidation("x-olg-build-hash", appHash);
                using var directResp = await _httpClient.SendAsync(directReq, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
                directResp.EnsureSuccessStatusCode();
                var directBytes = await directResp.Content.ReadAsByteArrayAsync(cancellationToken);
                var decodedDirect = DecodeOnlineMasterDataPayload(directBytes, directResp);
                await WriteFileAtomicallyAsync(outputPath, decodedDirect, cancellationToken);
                return new MasterDataSyncResult(outputPath, decodedDirect.Length, "remote_cdn_direct");
            }

            var downloadedBytes = await response.Content.ReadAsByteArrayAsync(cancellationToken);
            var msgpackBytes = DecodeOnlineMasterDataPayload(downloadedBytes, response);
            await WriteFileAtomicallyAsync(outputPath, msgpackBytes, cancellationToken);
            Console.WriteLine($"  wrote {outputPath} ({Format.Bytes(msgpackBytes.Length)})");
            return new MasterDataSyncResult(outputPath, msgpackBytes.Length, "remote_cdn");
        }
        catch (Exception ex)
        {
            onlineError = ex;
            Console.Error.WriteLine($"Online MasterData fetch failed: {ex.Message}");
        }

        if (allowLocalClientCache && fallbackLocalCachePath != null && IsValidMasterDataMsgPackFile(fallbackLocalCachePath, out var fallbackLen))
        {
            Console.WriteLine($"Falling back to local MasterData cache ({Format.Bytes(fallbackLen)}): {fallbackLocalCachePath}");
            CopyFileAtomically(fallbackLocalCachePath, outputPath);
            return new MasterDataSyncResult(outputPath, fallbackLen, "local_download_cache_fallback");
        }

        throw new InvalidOperationException(
            $"Unable to obtain MasterData v{masterVersion} from local cache or online CDN.",
            onlineError);
    }

    public static string ComputeMasterDiskCacheFileName(string environmentName, string masterVersion)
    {
        var keyText = $"{environmentName}_{masterVersion}";
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(keyText));
        return Convert.ToHexString(digest.AsSpan(0, 16)).ToLowerInvariant() + ".dat";
    }

    public static bool IsValidMasterDataMsgPack(ReadOnlySpan<byte> data)
    {
        if (data.Length < 64)
            return false;

        int keyOffset;
        if (data[0] == 0xDE)
        {
            // map16: 0xDE + uint16_be count (e.g. 0xDE 0x01 0xAE = 430 tables)
            var count = BinaryPrimitives.ReadUInt16BigEndian(data.Slice(1, 2));
            if (count < 10)
                return false;
            keyOffset = 3;
        }
        else if (data[0] == 0xDF)
        {
            // map32: 0xDF + uint32_be count
            var count = BinaryPrimitives.ReadUInt32BigEndian(data.Slice(1, 4));
            if (count < 10 || count > 100_000)
                return false;
            keyOffset = 5;
        }
        else
        {
            return false;
        }

        if (keyOffset + 4 >= data.Length)
            return false;

        var strTag = data[keyOffset];
        int strStart;
        int strLen;
        if (strTag >= 0xA2 && strTag <= 0xBF)
        {
            strLen = strTag & 0x1F;
            strStart = keyOffset + 1;
        }
        else if (strTag == 0xD9 && keyOffset + 2 < data.Length)
        {
            strLen = data[keyOffset + 1];
            strStart = keyOffset + 2;
        }
        else
        {
            return false;
        }

        if (strLen < 2 || strStart + strLen > data.Length)
            return false;

        // First MasterData table key begins with "m_" (e.g. "m_ability" / "m_novel" / etc.)
        return data[strStart] == (byte)'m' && data[strStart + 1] == (byte)'_';
    }

    public static bool IsValidMasterDataMsgPackFile(string path, out long length)
    {
        length = 0;
        if (!File.Exists(path))
            return false;

        var info = new FileInfo(path);
        if (info.Length < 1024)
            return false;

        Span<byte> header = stackalloc byte[64];
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        var read = fs.Read(header);
        if (!IsValidMasterDataMsgPack(header[..read]))
            return false;

        length = info.Length;
        return true;
    }

    private byte[] DecodeOnlineMasterDataPayload(byte[] payload, HttpResponseMessage response)
    {
        if (IsValidMasterDataMsgPack(payload))
            return payload;

        // Check GZip magic (0x1F 0x8B)
        if (payload.Length > 2 && payload[0] == 0x1F && payload[1] == 0x8B)
        {
            using var input = new MemoryStream(payload);
            using var gzip = new GZipStream(input, CompressionMode.Decompress);
            using var output = new MemoryStream();
            gzip.CopyTo(output);
            var gunzipped = output.ToArray();
            if (IsValidMasterDataMsgPack(gunzipped))
                return gunzipped;
        }

        // Check X-Olg-Session encrypted API body if present
        if (response.Headers.TryGetValues("X-Olg-Session", out var sessionVals))
        {
            var decryptedApi = DecryptApiBody(payload, sessionVals.First());
            if (IsValidMasterDataMsgPack(decryptedApi))
                return decryptedApi;
        }

        // Check Laravel JSON base64 AES("abyss") or SHA256("abyss") / MD5("abyss") AES-CBC
        if (TryDecryptMasterWithPassphrase(payload, "abyss", out var decryptedMaster)
            && IsValidMasterDataMsgPack(decryptedMaster))
        {
            return decryptedMaster;
        }

        var previewHex = Convert.ToHexString(payload.AsSpan(0, Math.Min(16, payload.Length)));
        throw new InvalidDataException(
            $"Online MasterData payload ({payload.Length} bytes, header={previewHex}) is not a valid MessagePack master map.");
    }

    private static bool TryDecryptMasterWithPassphrase(byte[] payload, string passphrase, out byte[] result)
    {
        result = Array.Empty<byte>();
        var passBytes = Encoding.UTF8.GetBytes(passphrase);

        // Variant 1: XOR with UTF-8 passphrase bytes
        if (payload.Length >= 64)
        {
            Span<byte> probe = stackalloc byte[64];
            for (var i = 0; i < 64; i++)
                probe[i] = (byte)(payload[i] ^ passBytes[i % passBytes.Length]);
            if (IsValidMasterDataMsgPack(probe))
            {
                result = new byte[payload.Length];
                for (var i = 0; i < payload.Length; i++)
                    result[i] = (byte)(payload[i] ^ passBytes[i % passBytes.Length]);
                return true;
            }
        }

        // Variant 2: 16-byte IV prefix + AES-CBC (SHA256(passphrase) or MD5(passphrase))
        if (payload.Length > 32 && (payload.Length - 16) % 16 == 0)
        {
            var iv = payload.AsSpan(0, 16).ToArray();
            var cipher = payload.AsSpan(16).ToArray();
            foreach (var key in new[] { SHA256.HashData(passBytes), MD5.HashData(passBytes) })
            {
                try
                {
                    using var aes = Aes.Create();
                    aes.Key = key;
                    aes.IV = iv;
                    aes.Mode = CipherMode.CBC;
                    aes.Padding = PaddingMode.PKCS7;
                    using var dec = aes.CreateDecryptor();
                    var plain = dec.TransformFinalBlock(cipher, 0, cipher.Length);
                    if (IsValidMasterDataMsgPack(plain))
                    {
                        result = plain;
                        return true;
                    }
                }
                catch (CryptographicException)
                {
                }
            }
        }

        return false;
    }

    private static string BuildSecureMasterUrl(Uri uri, string key, int expireSeconds)
    {
        var expires = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + expireSeconds;
        var expiresText = expires.ToString(CultureInfo.InvariantCulture);
        var rawToSign = string.Concat(key, uri.AbsolutePath, expiresText);
        var md5 = MD5.HashData(Encoding.UTF8.GetBytes(rawToSign));
        var token = Convert.ToBase64String(md5)
            .Replace('+', '-')
            .Replace('/', '_')
            .Replace("=", string.Empty, StringComparison.Ordinal);
        return $"https://{uri.Host}{uri.AbsolutePath}?s={token}&t={expiresText}";
    }

    private static bool TryFindLocalAddressablesCatalog(AssetProfile profile, string expectedHash, out string localBinPath)
    {
        localBinPath = string.Empty;
        if (string.IsNullOrWhiteSpace(expectedHash))
            return false;

        foreach (var addrDir in EnumerateLocalLowSubdirectories(profile, "com.unity.addressables"))
        {
            IEnumerable<string> hashFiles;
            try
            {
                hashFiles = Directory.EnumerateFiles(addrDir, "*.hash", SearchOption.TopDirectoryOnly);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var hashFile in hashFiles)
            {
                string candidateHash;
                try
                {
                    candidateHash = File.ReadAllText(hashFile).Trim();
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    continue;
                }

                if (!string.Equals(candidateHash, expectedHash, StringComparison.OrdinalIgnoreCase))
                    continue;

                var siblingBin = Path.ChangeExtension(hashFile, ".bin");
                if (File.Exists(siblingBin) && HasValidCatalogMagic(siblingBin))
                {
                    localBinPath = siblingBin;
                    return true;
                }
            }
        }

        return false;
    }

    private static IEnumerable<string> EnumerateLocalLowSubdirectories(AssetProfile profile, string leafFolder)
    {
        var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (string.IsNullOrWhiteSpace(userProfile))
            yield break;

        var exnoaRoot = Path.Combine(userProfile, "AppData", "LocalLow", "EXNOA LLC_");
        if (!Directory.Exists(exnoaRoot))
            yield break;

        var appFolders = string.Equals(profile.Rating, "r18", StringComparison.OrdinalIgnoreCase)
            ? new[] { "ドットアビスX", "ドットアビス" }
            : new[] { "ドットアビス", "ドットアビスX" };

        foreach (var appFolder in appFolders)
        {
            var target = Path.Combine(exnoaRoot, appFolder, leafFolder);
            if (Directory.Exists(target))
                yield return target;
        }
    }

    private static bool HasValidCatalogMagic(string path)
    {
        if (!File.Exists(path))
            return false;

        var info = new FileInfo(path);
        if (info.Length < 32)
            return false;

        Span<byte> header = stackalloc byte[4];
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        if (fs.Read(header) < 4)
            return false;

        return BinaryPrimitives.ReadInt32LittleEndian(header) == AddressablesCatalogMagic;
    }

    private async Task<string> DownloadStringAsync(string url, CancellationToken cancellationToken)
    {
        Console.WriteLine($"Downloading {url}");
        using var response = await _httpClient.GetAsync(url, cancellationToken);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsStringAsync(cancellationToken);
    }

    private async Task DownloadFileAsync(string url, string path, CancellationToken cancellationToken)
    {
        Console.WriteLine($"Downloading {url}");
        using var response = await _httpClient.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        response.EnsureSuccessStatusCode();
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        var tmpPath = path + ".tmp";
        await using (var input = await response.Content.ReadAsStreamAsync(cancellationToken))
        await using (var output = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None, 1024 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan))
        {
            await input.CopyToAsync(output, cancellationToken);
        }

        File.Move(tmpPath, path, overwrite: true);
        Console.WriteLine($"  wrote {path}");
    }

    private static void CopyFileAtomically(string sourcePath, string destinationPath)
    {
        var fullSource = Path.GetFullPath(sourcePath);
        var fullDest = Path.GetFullPath(destinationPath);
        if (string.Equals(fullSource, fullDest, StringComparison.OrdinalIgnoreCase))
            return;

        Directory.CreateDirectory(Path.GetDirectoryName(fullDest)!);
        var tmpPath = fullDest + ".tmp";
        File.Copy(fullSource, tmpPath, overwrite: true);
        File.Move(tmpPath, fullDest, overwrite: true);
    }

    private static async Task WriteFileAtomicallyAsync(string destinationPath, byte[] bytes, CancellationToken cancellationToken)
    {
        var fullDest = Path.GetFullPath(destinationPath);
        Directory.CreateDirectory(Path.GetDirectoryName(fullDest)!);
        var tmpPath = fullDest + ".tmp";
        await File.WriteAllBytesAsync(tmpPath, bytes, cancellationToken);
        File.Move(tmpPath, fullDest, overwrite: true);
    }

    public void Dispose()
    {
        _httpClient.Dispose();
    }

    private byte[] DecryptApiBody(byte[] encryptedBody, string encryptedSessionHeader)
    {
        var session = DecryptLaravelString(encryptedSessionHeader);
        var aesKey = HMACSHA256.HashData(_appKeyBytes, Encoding.UTF8.GetBytes(session));
        if (encryptedBody.Length < 17)
            throw new InvalidDataException("Encrypted API body is too short.");

        var iv = encryptedBody.AsSpan(0, 16).ToArray();
        var cipherText = encryptedBody.AsSpan(16).ToArray();
        using var aes = Aes.Create();
        aes.Key = aesKey;
        aes.IV = iv;
        aes.Mode = CipherMode.CBC;
        aes.Padding = PaddingMode.PKCS7;
        using var decryptor = aes.CreateDecryptor();
        return decryptor.TransformFinalBlock(cipherText, 0, cipherText.Length);
    }

    private string DecryptLaravelString(string payload)
    {
        var decodedPayload = HttpUtility.UrlDecode(payload);
        var payloadJson = Encoding.UTF8.GetString(Convert.FromBase64String(decodedPayload));
        var node = JsonNode.Parse(payloadJson) as JsonObject
            ?? throw new InvalidDataException("Laravel payload was not a JSON object.");
        var ivText = node["iv"]?.GetValue<string>() ?? throw new InvalidDataException("Laravel payload has no iv.");
        var valueText = node["value"]?.GetValue<string>() ?? throw new InvalidDataException("Laravel payload has no value.");
        var mac = node["mac"]?.GetValue<string>() ?? string.Empty;

        var expectedMac = Convert.ToHexString(HMACSHA256.HashData(_appKeyBytes, Encoding.UTF8.GetBytes(ivText + valueText))).ToLowerInvariant();
        if (!string.IsNullOrEmpty(mac) && !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(expectedMac), Encoding.ASCII.GetBytes(mac)))
            throw new InvalidDataException("Laravel payload MAC validation failed.");

        var iv = Convert.FromBase64String(ivText);
        var cipherText = Convert.FromBase64String(valueText);
        using var aes = Aes.Create();
        aes.Key = _appKeyBytes;
        aes.IV = iv;
        aes.Mode = CipherMode.CBC;
        aes.Padding = PaddingMode.PKCS7;
        using var decryptor = aes.CreateDecryptor();
        var plain = decryptor.TransformFinalBlock(cipherText, 0, cipherText.Length);
        return ParsePhpSerializedString(Encoding.UTF8.GetString(plain));
    }

    private static string ParsePhpSerializedString(string value)
    {
        if (!value.StartsWith("s:", StringComparison.Ordinal))
            return value;
        var firstColon = value.IndexOf(':', 2);
        var firstQuote = value.IndexOf('"', firstColon + 1);
        var lastQuote = value.LastIndexOf('"');
        if (firstColon < 0 || firstQuote < 0 || lastQuote <= firstQuote)
            throw new InvalidDataException("Unsupported PHP serialized string payload.");
        return value[(firstQuote + 1)..lastQuote];
    }

    private static bool TryParseJsonObject(byte[] bytes, out JsonObject? json)
    {
        try
        {
            json = JsonNode.Parse(bytes) as JsonObject;
            return json != null;
        }
        catch (JsonException)
        {
            json = null;
            return false;
        }
    }

    private static string GetRequiredHeader(HttpResponseMessage response, string name)
    {
        if (response.Headers.TryGetValues(name, out var values))
            return values.First();
        throw new InvalidDataException($"Response did not include required header {name}.");
    }

    private static byte[] DecodeAppKey(string appKey)
    {
        const string prefix = "base64:";
        if (appKey.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return Convert.FromBase64String(appKey[prefix.Length..]);
        return Encoding.UTF8.GetBytes(appKey);
    }
}

internal sealed class MaintenanceResponse
{
    public MaintenanceResponse(JsonObject raw)
    {
        Raw = raw;
    }

    public JsonObject Raw { get; }

    public string GetVersion(string key)
    {
        var versions = Raw["versions"] as JsonObject
            ?? throw new InvalidDataException("Maintenance response has no versions object.");
        var values = versions[key] as JsonArray
            ?? throw new InvalidDataException($"Maintenance response has no version key '{key}'.");
        var version = values.Select(v => v?.GetValue<string>()).FirstOrDefault(v => !string.IsNullOrWhiteSpace(v));
        if (string.IsNullOrWhiteSpace(version))
            throw new InvalidDataException($"Maintenance version key '{key}' was empty.");
        return version;
    }

    public string GetMasterVersion()
    {
        return GetVersion("resource");
    }

    public JsonObject BuildEnrichedJson(string profileName, string assetVersionKey, string assetVersion, string masterVersion)
    {
        var clone = JsonNode.Parse(Raw.ToJsonString()) as JsonObject ?? new JsonObject();
        clone["profile"] = profileName;
        clone["assetVersionKey"] = assetVersionKey;
        clone["assetVersion"] = assetVersion;
        clone["masterVersion"] = masterVersion;
        return clone;
    }
}

internal sealed record CatalogFetchResult(
    string CatalogPath,
    string HashPath,
    string Hash,
    string BaseUrl,
    string Source);

internal sealed record MasterDataSyncResult(
    string OutputPath,
    long ByteLength,
    string Source);
