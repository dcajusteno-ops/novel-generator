const ENC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const TIME_LEN = 10;
const RAND_LEN = 16;

function encodeTime(now: number): string {
  let t = now;
  let out = "";
  for (let i = 0; i < TIME_LEN; i++) {
    out = ENC[t % 32] + out;
    t = Math.floor(t / 32);
  }
  return out;
}

function encodeRandom(): string {
  const bytes = new Uint8Array(RAND_LEN);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < RAND_LEN; i++) out += ENC[bytes[i] & 31];
  return out;
}

/** 26 字符 ULID，按时间单调可排序 */
export function ulid(now: number = Date.now()): string {
  return encodeTime(now) + encodeRandom();
}

export function now(): number {
  return Date.now();
}
