import { createHash } from 'node:crypto';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const RAW = 0x55;
const DAG_PB = 0x70;
const CHUNK_SIZE = 262_144;
const MAX_LINKS = 174;

/** A UnixFS node: its CID, the file bytes under it and the encoded bytes of its whole tree. */
type Node = { cid: Buffer; fileSize: number; treeSize: number };

const createCid = (codec: number, bytes: Uint8Array) =>
  Buffer.concat([
    Buffer.from([0x01, codec, 0x12, 0x20]),
    createHash('sha256').update(bytes).digest(),
  ]);

function toBase32(bytes: Buffer): string {
  let out = 'b';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >> bits) & 31];
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

function varint(value: number): number[] {
  return value < 0x80 ? [value] : [value % 0x80 | 0x80, ...varint(Math.floor(value / 0x80))];
}

// Protobuf fields: a number, and bytes with their length.
const numberField = (field: number, value: number) => Buffer.from([field << 3, ...varint(value)]);
const bytesField = (field: number, bytes: Uint8Array) =>
  Buffer.concat([Buffer.from([(field << 3) | 2, ...varint(bytes.length)]), bytes]);

function linkNodes(children: Node[]): Node {
  const fileSize = children.reduce((total, child) => total + child.fileSize, 0);
  const links = children.map(child =>
    bytesField(
      2,
      Buffer.concat([
        bytesField(1, child.cid),
        bytesField(2, Buffer.alloc(0)),
        numberField(3, child.treeSize),
      ]),
    ),
  );
  const file = Buffer.concat([
    numberField(1, 2),
    numberField(3, fileSize),
    ...children.map(child => numberField(4, child.fileSize)),
  ]);
  const encoded = Buffer.concat([...links, bytesField(1, file)]);
  const treeSize = encoded.length + children.reduce((total, child) => total + child.treeSize, 0);
  return { cid: createCid(DAG_PB, encoded), fileSize, treeSize };
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

/**
 * The id a content server gives a file with this content (`hashV1` of `@dcl/hashing`, which the
 * deploy uses). A file over 256 KB is hashed in parts, and its id is that of the UnixFS tree
 * that links them.
 */
export function contentHash(content: Uint8Array): string {
  if (content.length <= CHUNK_SIZE) return toBase32(createCid(RAW, content));
  let nodes: Node[] = Array.from({ length: Math.ceil(content.length / CHUNK_SIZE) }, (_, index) => {
    const part = content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
    return { cid: createCid(RAW, part), fileSize: part.length, treeSize: part.length };
  });
  while (nodes.length > 1) nodes = chunk(nodes, MAX_LINKS).map(linkNodes);
  return toBase32(nodes[0].cid);
}
