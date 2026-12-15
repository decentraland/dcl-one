/**
 * Generates a hash from a string using the Web Crypto API
 * This uses SHA-256 algorithm which is widely supported in modern browsers
 *
 * @param input - The string to hash
 * @returns A promise that resolves to a hexadecimal hash string
 */
export async function generateHash(input: string): Promise<string> {
  // Use TextEncoder to convert string to Uint8Array
  const encoder = new TextEncoder();
  const data = encoder.encode(input);

  // Generate hash using SubtleCrypto API
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);

  // Convert ArrayBuffer to hex string
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

  return hashHex.slice(0, 16); // Return first 16 characters for brevity
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
// CIDv1 of raw bytes with their SHA-256.
const CID_PREFIX = [0x01, 0x55, 0x12, 0x20];

/**
 * The id the asset catalog gives a file with this content (`hashV1` of `@dcl/hashing`). Only for
 * files up to 256 KB, as bigger ones are hashed in parts.
 */
export async function getContentHash(content: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(content));
  const bits = [...CID_PREFIX, ...new Uint8Array(digest)]
    .map(byte => byte.toString(2).padStart(8, '0'))
    .join('');
  const letters = bits.match(/.{1,5}/g)!.map(chunk => BASE32[parseInt(chunk.padEnd(5, '0'), 2)]);
  return `b${letters.join('')}`;
}

/**
 * Generates a thumbnail filename based on the asset path
 * This ensures unique thumbnail names even for assets with the same filename
 * in different directories.
 * @param assetPath - The full path to the asset file
 * @returns A promise that resolves to a unique thumbnail filename
 */
export async function getThumbnailHashNameForAsset(
  assetPath: string,
  extension: 'png' | 'webp' = 'png',
): Promise<string> {
  // Normalize path separators to forward slashes
  const normalizedPath = assetPath.replace(/\\/g, '/');

  // Generate hash from the full path
  const pathHash = await generateHash(normalizedPath);

  return `${pathHash}.${extension}`;
}
