/** Login credentials and account-derived caches isolated for packaged ZCode Preview.
 * MCP, SSH and PaySwap credentials retain their existing storage location. */
export function isPreviewLoginCredentialKey(key: string): boolean {
  const normalized = key.trim();
  return (
    normalized.startsWith("oauth:") ||
    normalized === "zcodejwttoken" ||
    normalized === "auth_token" ||
    normalized === "refresh_token" ||
    normalized.startsWith("account-provider:") ||
    normalized.startsWith("project-key-location:")
  );
}
