const MAX_WEBP_BYTES = 800 * 1024;
const ALLOWED_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);

function readTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

export interface SanitizedWebp {
  bytes: Uint8Array;
  width: number;
  height: number;
}

/**
 * Validates WebP magic bytes and RIFF chunk structure, strips EXIF/XMP/ICCP
 * metadata chunks, and rebuilds a canonical WebP binary buffer.
 */
export function validateAndSanitizeWebp(input: Uint8Array): SanitizedWebp {
  if (input.byteLength < 20 || input.byteLength > MAX_WEBP_BYTES) {
    throw new Error('INVALID_IMAGE_SIZE');
  }
  if (readTag(input, 0) !== 'RIFF' || readTag(input, 8) !== 'WEBP') {
    throw new Error('INVALID_IMAGE_MAGIC');
  }

  const declaredSize = readUint32LE(input, 4);
  if (declaredSize + 8 > input.byteLength || declaredSize < 12) {
    throw new Error('INVALID_WEBP_STRUCTURE');
  }

  const endLimit = declaredSize + 8;
  let offset = 12;
  let width = 0;
  let height = 0;
  const keptChunks: Array<{ header: Uint8Array; payload: Uint8Array; pad: boolean }> = [];

  while (offset + 8 <= endLimit) {
    const chunkId = readTag(input, offset);
    const chunkSize = readUint32LE(input, offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    if (payloadEnd > endLimit) {
      throw new Error('CORRUPT_WEBP_CHUNK');
    }

    if (ALLOWED_CHUNKS.has(chunkId)) {
      const payload = input.slice(payloadStart, payloadEnd);

      if (chunkId === 'VP8X' && payload.byteLength >= 10) {
        // Clear ICCP (0x20), EXIF (0x08), XMP (0x04) metadata flags
        payload[0] = payload[0] & ~(0x20 | 0x08 | 0x04);
        width = readUint24LE(payload, 4) + 1;
        height = readUint24LE(payload, 7) + 1;
      } else if (chunkId === 'VP8 ' && payload.byteLength >= 10 && width === 0) {
        if (payload[3] === 0x9d && payload[4] === 0x01 && payload[5] === 0x2a) {
          width = (payload[6] | (payload[7] << 8)) & 0x3fff;
          height = (payload[8] | (payload[9] << 8)) & 0x3fff;
        }
      } else if (chunkId === 'VP8L' && payload.byteLength >= 5 && payload[0] === 0x2f && width === 0) {
        const bits = readUint32LE(payload, 1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      }

      const header = new Uint8Array(8);
      for (let i = 0; i < 4; i++) header[i] = chunkId.charCodeAt(i);
      writeUint32LE(header, 4, payload.byteLength);
      keptChunks.push({ header, payload, pad: (payload.byteLength & 1) === 1 });
    }

    offset = payloadEnd + (chunkSize & 1);
  }

  if (keptChunks.length === 0 || width <= 0 || height <= 0 || width > 4096 || height > 4096) {
    throw new Error('INVALID_WEBP_DIMENSIONS');
  }

  let bodyLen = 4; // "WEBP"
  for (const c of keptChunks) {
    bodyLen += 8 + c.payload.byteLength + (c.pad ? 1 : 0);
  }

  const out = new Uint8Array(8 + bodyLen);
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46; // RIFF
  writeUint32LE(out, 4, bodyLen);
  out[8] = 0x57; out[9] = 0x45; out[10] = 0x42; out[11] = 0x50; // WEBP

  let writeOffset = 12;
  for (const c of keptChunks) {
    out.set(c.header, writeOffset);
    writeOffset += 8;
    out.set(c.payload, writeOffset);
    writeOffset += c.payload.byteLength;
    if (c.pad) {
      out[writeOffset] = 0;
      writeOffset += 1;
    }
  }

  return { bytes: out, width, height };
}
