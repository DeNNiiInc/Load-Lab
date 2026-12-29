using System.Text.Json;
using System.Text.RegularExpressions;

namespace LoadLab.Core;

public static partial class Tenancy
{
    public const string DefaultOrgId = "default";
    public const string DefaultProjectId = "default";

    public static readonly string[] Roles = ["viewer", "reviewer", "operator", "project_admin", "org_admin"];

    private static readonly Dictionary<string, int> RoleRank = new()
    {
        ["viewer"] = 1,
        ["reviewer"] = 2,
        ["operator"] = 3,
        ["project_admin"] = 4,
        ["org_admin"] = 5
    };

    [GeneratedRegex(@"^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$")]
    private static partial Regex SlugRegex();

    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$")]
    private static partial Regex NameRegex();

    [GeneratedRegex(@"^[A-Za-z0-9._-]{1,48}$")]
    private static partial Regex ActorRegex();

    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$")]
    private static partial Regex TagRegex();

    [GeneratedRegex(@"^#[0-9a-fA-F]{6}$")]
    private static partial Regex HexColorRegex();

    public static bool IsValidRole(string? role) => role is not null && RoleRank.ContainsKey(role);

    public static bool RoleAtLeast(string? role, string minimum) =>
        role is not null && RoleRank.GetValueOrDefault(role) >= RoleRank.GetValueOrDefault(minimum, int.MaxValue);

    public static bool CanRunTests(string? role) => RoleAtLeast(role, "operator");
    public static bool CanTagReports(string? role) => RoleAtLeast(role, "reviewer");
    public static bool CanDeleteReports(string? role) => RoleAtLeast(role, "operator");
    public static bool CanReadAudit(string? role) => RoleAtLeast(role, "operator");
    public static bool CanManageOrg(string? role) => RoleAtLeast(role, "operator");
    public static bool CanManageMemberships(string? role) => RoleAtLeast(role, "project_admin") || role == "operator";

    public static string EffectiveOrgId(Identity identity) =>
        !string.IsNullOrEmpty(identity.OrgId) ? identity.OrgId :
        !string.IsNullOrEmpty(identity.Tenant) ? identity.Tenant! :
        DefaultOrgId;

    public static void AssertOrgAccess(Identity? identity, string? targetOrgId)
    {
        if (identity is null) throw new HttpErrorException(401, "Authentication required.");
        if (string.IsNullOrEmpty(targetOrgId) || EffectiveOrgId(identity) != targetOrgId)
            throw new HttpErrorException(403, "Cannot access resources belonging to another organisation.");
    }

    public static void ValidateSlug(string? slug, string label)
    {
        if (string.IsNullOrEmpty(slug) || !SlugRegex().IsMatch(slug))
            throw new ArgumentException($"{label} slug must be lowercase letters, digits, or dashes (1-48 chars).");
    }

    public static string ValidateName(string? name, string label)
    {
        var trimmed = name?.Trim() ?? "";
        if (!NameRegex().IsMatch(trimmed))
            throw new ArgumentException($"{label} name must be 1-80 valid characters.");
        return trimmed;
    }

    public static void ValidateActor(string? actor)
    {
        if (string.IsNullOrEmpty(actor) || !ActorRegex().IsMatch(actor))
            throw new ArgumentException("Actor must be 1-48 alphanumeric, dot, dash, or underscore characters.");
    }

    public static void ValidateTag(string? tag)
    {
        if (tag is not null && tag.Length > 0 && !TagRegex().IsMatch(tag))
            throw new ArgumentException("Tag must be up to 32 valid characters.");
    }

    public static void ValidateHexColor(string? color)
    {
        if (color is not null && color.Length > 0 && !HexColorRegex().IsMatch(color))
            throw new ArgumentException("Branding primaryColor must be a #RRGGBB hex color.");
    }

    public static Dictionary<string, object?> ParseBrandingPatch(JsonElement el)
    {
        var dict = new Dictionary<string, object?>();
        if (el.TryGetProperty("displayName", out var dn) && dn.ValueKind == JsonValueKind.String)
        {
            var s = dn.GetString()?.Trim() ?? "";
            if (s.Length > 80) throw new ArgumentException("Branding displayName must be at most 80 characters.");
            dict["displayName"] = s;
        }
        if (el.TryGetProperty("primaryColor", out var pc) && pc.ValueKind == JsonValueKind.String)
        {
            var s = pc.GetString()?.Trim() ?? "";
            ValidateHexColor(s);
            dict["primaryColor"] = s;
        }
        if (el.TryGetProperty("footerNote", out var fn) && fn.ValueKind == JsonValueKind.String)
        {
            var s = fn.GetString()?.Trim() ?? "";
            if (s.Length > 160) throw new ArgumentException("Branding footerNote must be at most 160 characters.");
            dict["footerNote"] = s;
        }
        return dict;
    }

    public static Dictionary<string, object?> ParseSloPatch(JsonElement el)
    {
        var dict = new Dictionary<string, object?>();
        if (el.TryGetProperty("p95Ms", out var p95) && p95.ValueKind == JsonValueKind.Number)
        {
            var v = p95.GetInt32();
            if (v is < 1 or > 10000) throw new ArgumentException("SLO p95Ms must be an integer from 1 to 10000.");
            dict["p95Ms"] = v;
        }
        if (el.TryGetProperty("errorRatePct", out var err) && err.ValueKind == JsonValueKind.Number)
        {
            var v = err.GetDouble();
            if (v is < 0 or > 100 || !double.IsFinite(v)) throw new ArgumentException("SLO errorRatePct must be 0 to 100.");
            dict["errorRatePct"] = Math.Round(v, 2);
        }
        if (el.TryGetProperty("availabilityPct", out var avail) && avail.ValueKind == JsonValueKind.Number)
        {
            var v = avail.GetDouble();
            if (v is < 0 or > 100 || !double.IsFinite(v)) throw new ArgumentException("SLO availabilityPct must be 0 to 100.");
            dict["availabilityPct"] = Math.Round(v, 3);
        }
        return dict;
    }
}
