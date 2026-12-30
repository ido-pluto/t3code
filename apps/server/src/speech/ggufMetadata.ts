// Minimal GGUF v2/v3 header reader for extracting display metadata from local speech models.

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_KV_SCAN = 48;

const GGUF_TYPE_UINT8 = 0;
const GGUF_TYPE_INT8 = 1;
const GGUF_TYPE_UINT16 = 2;
const GGUF_TYPE_INT16 = 3;
const GGUF_TYPE_UINT32 = 4;
const GGUF_TYPE_INT32 = 5;
const GGUF_TYPE_FLOAT32 = 6;
const GGUF_TYPE_BOOL = 7;
const GGUF_TYPE_STRING = 8;
const GGUF_TYPE_ARRAY = 9;
const GGUF_TYPE_UINT64 = 10;
const GGUF_TYPE_INT64 = 11;
const GGUF_TYPE_FLOAT64 = 12;

export interface GgufHeaderMetadata {
  readonly version: number;
  readonly architecture?: string;
  readonly name?: string;
  readonly sizeLabel?: string;
}

const SCALAR_BYTE_LENGTH: Readonly<Partial<Record<number, number>>> = {
  [GGUF_TYPE_UINT8]: 1,
  [GGUF_TYPE_INT8]: 1,
  [GGUF_TYPE_BOOL]: 1,
  [GGUF_TYPE_UINT16]: 2,
  [GGUF_TYPE_INT16]: 2,
  [GGUF_TYPE_UINT32]: 4,
  [GGUF_TYPE_INT32]: 4,
  [GGUF_TYPE_FLOAT32]: 4,
  [GGUF_TYPE_UINT64]: 8,
  [GGUF_TYPE_INT64]: 8,
  [GGUF_TYPE_FLOAT64]: 8,
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Parses the leading bytes of a GGUF v2/v3 file. Returns `null` if the bytes do not start with a
 * valid GGUF header; stops gracefully if an array or truncated metadata block is reached.
 */
export function parseGgufHeader(bytes: Uint8Array): GgufHeaderMetadata | null {
  if (bytes.byteLength < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GGUF_MAGIC) return null;
  const version = view.getUint32(4, true);
  if (version < 2 || version > 3) return null;

  const kvCountBig = view.getBigUint64(16, true);
  const kvCount = Number(kvCountBig > BigInt(MAX_KV_SCAN) ? BigInt(MAX_KV_SCAN) : kvCountBig);
  let offset = 24;

  const readString = (): string | null => {
    if (offset + 8 > bytes.byteLength) return null;
    const lenBig = view.getBigUint64(offset, true);
    offset += 8;
    if (lenBig > BigInt(MAX_HEADER_BYTES)) return null;
    const len = Number(lenBig);
    if (offset + len > bytes.byteLength) return null;
    const str = utf8Decoder.decode(bytes.subarray(offset, offset + len));
    offset += len;
    return str;
  };

  let architecture: string | undefined;
  let name: string | undefined;
  let sizeLabel: string | undefined;

  for (let i = 0; i < kvCount; i += 1) {
    const key = readString();
    if (key === null || offset + 4 > bytes.byteLength) break;
    const valueType = view.getUint32(offset, true);
    offset += 4;

    if (valueType === GGUF_TYPE_STRING) {
      const value = readString();
      if (value === null) break;
      if (key === "general.architecture") architecture = value;
      else if (key === "general.name") name = value;
      else if (key === "general.size_label") sizeLabel = value;
      continue;
    }

    const scalarLen = SCALAR_BYTE_LENGTH[valueType];
    if (scalarLen !== undefined) {
      if (offset + scalarLen > bytes.byteLength) break;
      offset += scalarLen;
      continue;
    }

    if (valueType === GGUF_TYPE_ARRAY) {
      if (offset + 12 > bytes.byteLength) break;
      const elemType = view.getUint32(offset, true);
      const elemCountBig = view.getBigUint64(offset + 4, true);
      offset += 12;
      const elemScalar = SCALAR_BYTE_LENGTH[elemType];
      if (elemScalar !== undefined && elemCountBig <= BigInt(MAX_HEADER_BYTES)) {
        const skip = Number(elemCountBig) * elemScalar;
        if (offset + skip > bytes.byteLength) break;
        offset += skip;
        continue;
      }
      if (elemType === GGUF_TYPE_STRING && elemCountBig <= 256n) {
        let ok = true;
        for (let j = 0; j < Number(elemCountBig); j += 1) {
          if (readString() === null) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
        continue;
      }
      break;
    }

    break;
  }

  return {
    version,
    ...(architecture ? { architecture } : {}),
    ...(name ? { name } : {}),
    ...(sizeLabel ? { sizeLabel } : {}),
  };
}

export const GGUF_HEADER_PROBE_BYTES = MAX_HEADER_BYTES;
