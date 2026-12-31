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

/** The SHA-256 of `bytes`, whatever their size. */
export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const RAW = 0x55;
const DAG_PB = 0x70;
const CHUNK_SIZE = 262_144;
const MAX_CHUNKS = 174;

/** CIDv1 of `bytes` with their SHA-256. */
async function createCid(codec: number, bytes: Uint8Array): Promise<number[]> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  return [0x01, codec, 0x12, 0x20, ...new Uint8Array(digest)];
}

function toBase32(bytes: readonly number[]): string {
  const bits = bytes.map(byte => byte.toString(2).padStart(8, '0')).join('');
  const letters = bits.match(/.{1,5}/g)!.map(chunk => BASE32[parseInt(chunk.padEnd(5, '0'), 2)]);
  return `b${letters.join('')}`;
}

function varint(value: number): number[] {
  return value < 0x80 ? [value] : [value % 0x80 | 0x80, ...varint(Math.floor(value / 0x80))];
}

// Protobuf fields: a number, and bytes with their length.
const numberField = (field: number, value: number) => [field << 3, ...varint(value)];
const bytesField = (field: number, bytes: readonly number[]) => [
  (field << 3) | 2,
  ...varint(bytes.length),
  ...bytes,
];

/**
 * The id the asset catalog gives a file with this content (`hashV1` of `@dcl/hashing`). A file
 * over 256 KB is hashed in parts, and its id is that of the UnixFS node that links them.
 */
export async function getContentHash(content: Uint8Array): Promise<string> {
  if (content.length <= CHUNK_SIZE) return toBase32(await createCid(RAW, content));

  const chunks = Array.from({ length: Math.ceil(content.length / CHUNK_SIZE) }, (_, index) =>
    content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
  );
  // Past this the parts are linked in levels.
  if (chunks.length > MAX_CHUNKS) throw new Error(`Too big to hash: ${content.length} bytes`);
  const links = await Promise.all(
    chunks.map(async chunk => [
      ...bytesField(1, await createCid(RAW, chunk)),
      ...bytesField(2, []),
      ...numberField(3, chunk.length),
    ]),
  );
  const file = [
    ...numberField(1, 2),
    ...numberField(3, content.length),
    ...chunks.flatMap(chunk => numberField(4, chunk.length)),
  ];
  const node = [...links.flatMap(link => bytesField(2, link)), ...bytesField(1, file)];
  return toBase32(await createCid(DAG_PB, Uint8Array.from(node)));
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
