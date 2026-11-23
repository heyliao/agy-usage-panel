/**
 * Lightweight protobuf wire-format decoder for Antigravity local SQLite BLOBs.
 * Uses BigInt during varint accumulation to avoid 32-bit JS bitwise overflow.
 */

export type PbFieldValue = number | Uint8Array;
export type PbEntry = readonly [wireType: number, value: PbFieldValue];
export type PbMessage = Map<number, PbEntry[]>;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function readVarint(buf: Uint8Array, start: number): [number, number] | null {
  let val = 0n;
  let shift = 0n;
  let idx = start;
  const len = buf.length;

  while (idx < len) {
    const b = buf[idx++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      const num = val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number.MAX_SAFE_INTEGER;
      return [num, idx];
    }
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

export function parsePb(buf: Uint8Array): PbMessage {
  const fields: PbMessage = new Map();
  let idx = 0;
  const len = buf.length;

  while (idx < len) {
    const keyRes = readVarint(buf, idx);
    if (!keyRes) break;
    const [key, nextIdx] = keyRes;
    idx = nextIdx;

    const fieldNum = Math.floor(key / 8);
    const wireType = key & 0x07;
    if (fieldNum === 0) break;

    if (wireType === 0) {
      const valRes = readVarint(buf, idx);
      if (!valRes) break;
      idx = valRes[1];
      let list = fields.get(fieldNum);
      if (!list) {
        list = [];
        fields.set(fieldNum, list);
      }
      list.push([0, valRes[0]]);
    } else if (wireType === 1) {
      if (idx + 8 > len) break;
      const slice = buf.subarray(idx, idx + 8);
      idx += 8;
      let list = fields.get(fieldNum);
      if (!list) {
        list = [];
        fields.set(fieldNum, list);
      }
      list.push([1, slice]);
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, idx);
      if (!lenRes) break;
      const byteLen = lenRes[0];
      idx = lenRes[1];
      if (byteLen < 0 || idx + byteLen > len) break;
      const slice = buf.subarray(idx, idx + byteLen);
      idx += byteLen;
      let list = fields.get(fieldNum);
      if (!list) {
        list = [];
        fields.set(fieldNum, list);
      }
      list.push([2, slice]);
    } else if (wireType === 5) {
      if (idx + 4 > len) break;
      const slice = buf.subarray(idx, idx + 4);
      idx += 4;
      let list = fields.get(fieldNum);
      if (!list) {
        list = [];
        fields.set(fieldNum, list);
      }
      list.push([5, slice]);
    } else {
      break;
    }
  }
  return fields;
}

export function pbVarint(msg: PbMessage, fieldNum: number, fallback = 0): number {
  const entries = msg.get(fieldNum);
  if (!entries) return fallback;
  for (const [wt, val] of entries) {
    if (wt === 0 && typeof val === "number") return val;
  }
  return fallback;
}

export function pbBytes(msg: PbMessage, fieldNum: number): Uint8Array | null {
  const entries = msg.get(fieldNum);
  if (!entries) return null;
  for (const [wt, val] of entries) {
    if (wt === 2 && val instanceof Uint8Array) return val;
  }
  return null;
}

export function pbString(msg: PbMessage, fieldNum: number): string {
  const b = pbBytes(msg, fieldNum);
  if (!b || b.length === 0) return "";
  return UTF8_DECODER.decode(b);
}

export function pbTimestamp(msg: PbMessage, fieldNum: number): number {
  const b = pbBytes(msg, fieldNum);
  if (!b) return 0;
  const tsPb = parsePb(b);
  const sec = pbVarint(tsPb, 1, 0);
  if (sec <= 0) return 0;
  const nanos = pbVarint(tsPb, 2, 0);
  return sec + nanos / 1e9;
}
