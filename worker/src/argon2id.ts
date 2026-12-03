import argon2Module from './argon2.wasm';
import blake2bModule from './blake2b.wasm';

interface HashWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  Hash_Init: (param: number | null) => void;
  Hash_Update: (len: number) => void;
  Hash_Final: (padding: number | null) => void;
  Hash_SetMemorySize: (size: number) => void;
  Hash_GetBuffer: () => number;
  Hash_Calculate: (len: number, initParam: number, digestParam: number | null) => void;
}

const MAX_HEAP = 16 * 1024;
const textEncoder = new TextEncoder();

function encodeBase64NoPad(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/=+$/, '');
}

function decodeBase64(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const binary = atob(str + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function int32LE(value: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setInt32(0, value, true);
  return new Uint8Array(buf);
}

async function createBlake2b(bits: number) {
  const instance = await WebAssembly.instantiate(blake2bModule, {});
  const exports = instance.exports as HashWasmExports;
  const bufOffset = exports.Hash_GetBuffer();
  const mem = new Uint8Array(exports.memory.buffer, bufOffset, MAX_HEAP);
  const digestBytes = bits / 8;

  const init = () => {
    exports.Hash_Init(bits);
  };

  const update = (data: Uint8Array) => {
    let offset = 0;
    while (offset < data.length) {
      const chunk = data.subarray(offset, offset + MAX_HEAP);
      mem.set(chunk);
      exports.Hash_Update(chunk.length);
      offset += chunk.length;
    }
  };

  const digest = (): Uint8Array => {
    exports.Hash_Final(null);
    return mem.slice(0, digestBytes);
  };

  init();
  return { init, update, digest };
}

async function blake2bVariable(
  blake512: Awaited<ReturnType<typeof createBlake2b>>,
  buf: Uint8Array,
  len: number
): Promise<Uint8Array> {
  if (len <= 64) {
    const blake = await createBlake2b(len * 8);
    blake.update(int32LE(len));
    blake.update(buf);
    return blake.digest();
  }
  const r = Math.ceil(len / 32) - 2;
  const ret = new Uint8Array(len);
  blake512.init();
  blake512.update(int32LE(len));
  blake512.update(buf);
  let vp = blake512.digest();
  ret.set(vp.subarray(0, 32), 0);

  for (let i = 1; i < r; i++) {
    blake512.init();
    blake512.update(vp);
    vp = blake512.digest();
    ret.set(vp.subarray(0, 32), i * 32);
  }

  const partial = len - 32 * r;
  if (partial === 64) {
    blake512.init();
    blake512.update(vp);
    vp = blake512.digest();
    ret.set(vp.subarray(0, 64), r * 32);
  } else {
    const blakeSmall = await createBlake2b(partial * 8);
    blakeSmall.update(vp);
    vp = blakeSmall.digest();
    ret.set(vp.subarray(0, partial), r * 32);
  }
  return ret;
}

async function computeArgon2idRaw(params: {
  password: string;
  salt: Uint8Array;
  memorySize: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
}): Promise<Uint8Array> {
  const { salt, memorySize, iterations, parallelism, hashLength } = params;
  const passwordBytes = textEncoder.encode(params.password);
  const version = 0x13;
  const hashType = 2; // Argon2id

  const [instance, blake512] = await Promise.all([
    WebAssembly.instantiate(argon2Module, {}),
    createBlake2b(512),
  ]);
  const exports = instance.exports as HashWasmExports;

  const totalSize = memorySize * 1024 + 1024;
  exports.Hash_GetBuffer();
  exports.Hash_SetMemorySize(totalSize);
  const bufferOffset = exports.Hash_GetBuffer();
  const memoryView = new Uint8Array(exports.memory.buffer, bufferOffset, totalSize);

  const initVector = new Uint8Array(24);
  const ivView = new DataView(initVector.buffer);
  ivView.setInt32(0, parallelism, true);
  ivView.setInt32(4, hashLength, true);
  ivView.setInt32(8, memorySize, true);
  ivView.setInt32(12, iterations, true);
  ivView.setInt32(16, version, true);
  ivView.setInt32(20, hashType, true);
  memoryView.set(initVector, memorySize * 1024);

  blake512.init();
  blake512.update(initVector);
  blake512.update(int32LE(passwordBytes.length));
  blake512.update(passwordBytes);
  blake512.update(int32LE(salt.length));
  blake512.update(salt);
  blake512.update(int32LE(0)); // secret len
  blake512.update(int32LE(0)); // associated data len

  const segments = Math.floor(memorySize / (parallelism * 4));
  const lanes = segments * 4;
  const param = new Uint8Array(72);
  const h0 = blake512.digest();
  param.set(h0);

  for (let lane = 0; lane < parallelism; lane++) {
    param.set(int32LE(0), 64);
    param.set(int32LE(lane), 68);
    let pos = lane * lanes;
    let chunk = await blake2bVariable(blake512, param, 1024);
    memoryView.set(chunk, pos * 1024);
    pos += 1;
    param.set(int32LE(1), 64);
    chunk = await blake2bVariable(blake512, param, 1024);
    memoryView.set(chunk, pos * 1024);
  }

  exports.Hash_Calculate(0, memorySize, null);
  const finalBlock = memoryView.slice(0, 1024);
  return blake2bVariable(blake512, finalBlock, hashLength);
}

export async function encodeArgon2id(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const memorySize = 2048;
  const iterations = 2;
  const parallelism = 1;
  const hashLength = 32;

  const raw = await computeArgon2idRaw({
    password,
    salt,
    memorySize,
    iterations,
    parallelism,
    hashLength,
  });

  return `$argon2id$v=19$m=${memorySize},t=${iterations},p=${parallelism}$${encodeBase64NoPad(salt)}$${encodeBase64NoPad(raw)}`;
}

export async function verifyArgon2id(password: string, encodedHash: string): Promise<boolean> {
  const match = encodedHash.match(
    /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/
  );
  if (!match) return false;
  const memorySize = Number(match[1]);
  const iterations = Number(match[2]);
  const parallelism = Number(match[3]);
  const salt = decodeBase64(match[4]);
  const expected = decodeBase64(match[5]);

  if (
    !Number.isInteger(memorySize) ||
    !Number.isInteger(iterations) ||
    !Number.isInteger(parallelism) ||
    salt.length < 8 ||
    expected.length < 16
  ) {
    return false;
  }

  const computed = await computeArgon2idRaw({
    password,
    salt,
    memorySize,
    iterations,
    parallelism,
    hashLength: expected.length,
  });

  if (computed.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < computed.length; i++) {
    diff |= computed[i] ^ expected[i];
  }
  return diff === 0;
}
