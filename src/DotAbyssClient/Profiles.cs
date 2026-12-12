using System.Text;

namespace DotAbyssClient;

internal sealed class AssetProfile
{
    public const string DefaultProfileName = "windows-dmm-r18";

    public static readonly string[] SupportedNames =
    {
        "windows-dmm-r18",
        "windows-dmm-normal",
        "android-dmm-r18",
        "android-dmm-normal",
        "android-googleplay-normal",
        "ios-dmm-r18",
        "ios-appstore-normal",
        "webgl-r18",
        "webgl-normal"
    };

    private const string ProdApiRoot = "https://api.abyss-prod.dotabyss.dmmgames.com/";
    private const string ProdResourceRoot = "https://api.abyss-prod.dotabyss.dmmgames.com/resources/";
    private const string ProdMasterRoot = "https://api.abyss-prod.dotabyss.dmmgames.com/data/";

    private const string ProdR18ApiRoot = "https://api.abyss-prod-r18.dotabyss.dmmgames.com/";
    private const string ProdR18ResourceRoot = "https://api.abyss-prod-r18.dotabyss.dmmgames.com/resources/";
    private const string ProdR18MasterRoot = "https://api.abyss-prod-r18.dotabyss.dmmgames.com/data/";

    private AssetProfile(
        string name,
        string apiRoot,
        string resourceRoot,
        string masterRoot,
        string platform,
        string rating,
        string assetVersionKey)
    {
        Name = name;
        ApiRoot = EnsureTrailingSlash(apiRoot);
        ResourceRoot = EnsureTrailingSlash(resourceRoot);
        MasterRoot = EnsureTrailingSlash(masterRoot);
        Platform = platform;
        Rating = rating;
        AssetVersionKey = assetVersionKey;
    }

    public string Name { get; }
    public string ApiRoot { get; }
    public string ResourceRoot { get; }
    public string MasterRoot { get; }
    public string Platform { get; }
    public string Rating { get; }
    public string AssetVersionKey { get; }

    public string BuildAddressablesBaseUrl(string version)
    {
        return JoinUrlSegments(ResourceRoot, Platform, Rating, "aas", version, "aa");
    }

    public string BuildCatalogUrl(string version, string catalogName, string extension)
    {
        return BuildAddressablesBaseUrl(version) + Uri.EscapeDataString(catalogName) + extension;
    }

    public static AssetProfile FromName(string name)
    {
        return name.Trim().ToLowerInvariant() switch
        {
            "windows-dmm-r18" or "standalone-dmm-r18" or "windows-r18" or "standalone-r18" => new AssetProfile(
                "windows-dmm-r18",
                ProdR18ApiRoot,
                ProdR18ResourceRoot,
                ProdR18MasterRoot,
                "windows",
                "r18",
                "AssetVersionStandaloneDmmR18"),
            "windows-dmm-normal" or "standalone-dmm-normal" or "windows-normal" or "standalone-normal" => new AssetProfile(
                "windows-dmm-normal",
                ProdApiRoot,
                ProdResourceRoot,
                ProdMasterRoot,
                "windows",
                "normal",
                "AssetVersionStandaloneDmmGeneral"),
            "android-dmm-r18" or "android-r18" => new AssetProfile(
                "android-dmm-r18",
                ProdR18ApiRoot,
                ProdR18ResourceRoot,
                ProdR18MasterRoot,
                "android",
                "r18",
                "AssetVersionAndroidDmmR18"),
            "android-dmm-normal" or "android-normal" => new AssetProfile(
                "android-dmm-normal",
                ProdApiRoot,
                ProdResourceRoot,
                ProdMasterRoot,
                "android",
                "normal",
                "AssetVersionAndroidDmmGeneral"),
            "android-googleplay-normal" or "android-googleplay" => new AssetProfile(
                "android-googleplay-normal",
                ProdApiRoot,
                ProdResourceRoot,
                ProdMasterRoot,
                "android_googleplay",
                "normal",
                "AssetVersionAndroidGooglePlayGeneral"),
            "ios-dmm-r18" or "ios-r18" => new AssetProfile(
                "ios-dmm-r18",
                ProdR18ApiRoot,
                ProdR18ResourceRoot,
                ProdR18MasterRoot,
                "ios",
                "r18",
                "AssetVersionIosDmmR18"),
            "ios-appstore-normal" or "ios-appstore" or "ios-normal" => new AssetProfile(
                "ios-appstore-normal",
                ProdApiRoot,
                ProdResourceRoot,
                ProdMasterRoot,
                "ios_appstore",
                "normal",
                "AssetVersionIosAppStoreGeneral"),
            "webgl-r18" or "web-dmm-r18" => new AssetProfile(
                "webgl-r18",
                ProdR18ApiRoot,
                ProdR18ResourceRoot,
                ProdR18MasterRoot,
                "webgl",
                "r18",
                "AssetVersionWebDmmR18"),
            "webgl-normal" or "web-dmm-normal" => new AssetProfile(
                "webgl-normal",
                ProdApiRoot,
                ProdResourceRoot,
                ProdMasterRoot,
                "webgl",
                "normal",
                "AssetVersionWebDmmGeneral"),
            _ => throw new ArgumentException($"Unknown profile '{name}'. Supported profiles: {string.Join(", ", SupportedNames)}")
        };
    }

    public static string EnsureTrailingSlash(string url)
    {
        return url.EndsWith("/", StringComparison.Ordinal) ? url : url + "/";
    }

    private static string JoinUrlSegments(params string[] segments)
    {
        var builder = new StringBuilder(EnsureTrailingSlash(segments[0].Trim()));
        foreach (var segment in segments.Skip(1))
        {
            var cleaned = segment.Trim('/');
            if (cleaned.Length == 0)
                continue;
            builder.Append(Uri.EscapeDataString(cleaned).Replace("%2F", "/", StringComparison.Ordinal));
            builder.Append('/');
        }

        return builder.ToString();
    }
}
