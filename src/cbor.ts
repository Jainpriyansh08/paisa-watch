/**
 * Minimal CBOR decoder — only what WebAuthn needs (attestation objects and COSE keys):
 * unsigned/negative ints, byte/text strings, arrays, maps, simple values. No floats, tags or indefinite lengths.
 */
export type Cbor = number | Uint8Array | string | Cbor[] | Map<number | string, Cbor> | boolean | null | undefined;

export function decodeCbor(data: Uint8Array, start = 0): { value: Cbor; end: number } {
  let p = start;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const need = (n: number) => { if (p + n > data.length) throw new Error("cbor: truncated"); };
  function len(info: number): number {
    if (info < 24) return info;
    if (info === 24) { need(1); return data[p++]!; }
    if (info === 25) { need(2); const v = view.getUint16(p); p += 2; return v; }
    if (info === 26) { need(4); const v = view.getUint32(p); p += 4; return v; }
    if (info === 27) { need(8); const v = Number(view.getBigUint64(p)); p += 8; if (!Number.isSafeInteger(v)) throw new Error("cbor: int too large"); return v; }
    throw new Error("cbor: unsupported length");
  }
  function item(depth: number): Cbor {
    if (depth > 16) throw new Error("cbor: too deep");
    need(1);
    const b = data[p++]!, major = b >> 5, info = b & 31;
    switch (major) {
      case 0: return len(info);
      case 1: return -1 - len(info);
      case 2: { const n = len(info); need(n); const v = data.slice(p, p + n); p += n; return v; }
      case 3: { const n = len(info); need(n); const v = new TextDecoder().decode(data.subarray(p, p + n)); p += n; return v; }
      case 4: { const n = len(info); const a: Cbor[] = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: {
        const n = len(info); const m = new Map<number | string, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = item(depth + 1);
          if (typeof k !== "number" && typeof k !== "string") throw new Error("cbor: bad map key");
          m.set(k, item(depth + 1));
        }
        return m;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new Error("cbor: unsupported simple value");
      default: throw new Error("cbor: unsupported type");
    }
  }
  const value = item(0);
  return { value, end: p };
}
