import { describe, expect, it } from "vite-plus/test";

import { parseGgufHeader } from "./ggufMetadata.ts";

function encodeGgufString(value: string): Uint8Array {
  const utf8 = new TextEncoder().encode(value);
  const out = new Uint8Array(8 + utf8.byteLength);
  new DataView(out.buffer).setBigUint64(0, BigInt(utf8.byteLength), true);
  out.set(utf8, 8);
  return out;
}

function makeTestGguf(entries: ReadonlyArray<readonly [string, string]>): Uint8Array {
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(24);
  const headerView = new DataView(header.buffer);
  header.set([0x47, 0x47, 0x55, 0x46], 0); // "GGUF"
  headerView.setUint32(4, 3, true); // version 3
  headerView.setBigUint64(8, 10n, true); // tensor count
  headerView.setBigUint64(16, BigInt(entries.length), true); // kv count
  parts.push(header);

  for (const [key, value] of entries) {
    parts.push(encodeGgufString(key));
    const typeBuf = new Uint8Array(4);
    new DataView(typeBuf.buffer).setUint32(0, 8, true); // string
    parts.push(typeBuf);
    parts.push(encodeGgufString(value));
  }

  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

describe("parseGgufHeader", () => {
  it("extracts version, architecture, name, and size_label from a GGUF v3 header", () => {
    const bytes = makeTestGguf([
      ["general.architecture", "whisper"],
      ["general.name", "ivrit.ai Whisper Large v3 Turbo"],
      ["general.size_label", "809M"],
    ]);
    expect(parseGgufHeader(bytes)).toEqual({
      version: 3,
      architecture: "whisper",
      name: "ivrit.ai Whisper Large v3 Turbo",
      sizeLabel: "809M",
    });
  });

  it("returns null for non-GGUF bytes", () => {
    expect(parseGgufHeader(new TextEncoder().encode("not a gguf file at all"))).toBeNull();
  });
});
