/** SHA-256 hex digest of a string, via the Web Crypto API. */
export async function generateHash(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);

  const hashBuffer = await crypto.subtle.digest('SHA-256', data);

  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

  return hashHex.slice(0, 16);
}

/** Thumbnail filename from the asset path; unique across directories that hold the same filename. */
export async function getThumbnailHashNameForAsset(
  assetPath: string,
  extension: 'png' | 'webp' = 'png',
): Promise<string> {
  const normalizedPath = assetPath.replace(/\\/g, '/');

  const pathHash = await generateHash(normalizedPath);

  return `${pathHash}.${extension}`;
}
