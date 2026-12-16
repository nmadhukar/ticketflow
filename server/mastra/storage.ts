/** Reads MASTRA_DATABASE_URL from environment. */
export function readStorageUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.MASTRA_DATABASE_URL?.trim();
  return value ? value : '';
}

/** Validates that the storage URL is a usable postgres:// URL. */
export function usableStorageUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = readStorageUrl(env);
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['postgres:', 'postgresql:'].includes(url.protocol) && url.username && url.password ? value : null;
  } catch {
    return null;
  }
}