// page.ts seals pager pages with the bag secretbox, XSalsa20-Poly1305.

import { randomBytes } from "@noble/ciphers/webcrypto";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa";
import { overflowMax } from "../blockpile/btree/overflow.ts";
import { pageBytes } from "../blockpile/btree/pager.ts";
import { Status } from "../consts.ts";
import { err, ok, type ValStat } from "../valstat.ts";

// The combined encrypt and decrypt helpers are async. Awaiting either
// commits an open IndexedDB transaction before the next request.

// nonceLen is the XSalsa20 nonce, in bytes. tagLen is the Poly1305 tag.
const nonceLen = 24;
const tagLen = 16;

// boxOver is the bytes the secretbox adds. A normal page stays pageBytes.
const boxOver = nonceLen + tagLen;

// pagePlain is the cache page. nonce || secretbox of it fits in pageBytes.
export const pagePlain = pageBytes - boxOver;

// sealPage returns nonce || secretbox under key. plain is left unchanged.
// A normal page is pagePlain bytes. An overflow is sealed at its own length.
export function sealPage(
  key: Uint8Array,
  id: number,
  plain: Uint8Array,
): ValStat<Uint8Array> {
  if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
  if (plain.byteLength < 1 || plain.byteLength > overflowMax) {
    return err(Status.InvalidMessage);
  }

  // A fresh nonce. Reusing one with this key would leak the plaintext xor.
  let nonce: Uint8Array;
  try {
    nonce = randomBytes(nonceLen);
  } catch {
    return err(Status.CryptoError);
  }
  try {
    const body = xsalsa20poly1305(key, nonce).encrypt(plain);
    if (body.byteLength !== plain.byteLength + tagLen) {
      return err(Status.CryptoError);
    }
    const out = new Uint8Array(nonceLen + body.byteLength);
    out.set(nonce);
    out.set(body, nonceLen);
    return ok(out);
  } catch {
    return err(Status.CryptoError);
  } finally {
    nonce.fill(0);
  }
}

// openPage returns the plaintext page. A bad tag is DecryptionError.
export function openPage(
  key: Uint8Array,
  id: number,
  stored: Uint8Array,
): ValStat<Uint8Array> {
  if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
  const plainLen = stored.byteLength - nonceLen - tagLen;
  if (plainLen < 1 || plainLen > overflowMax) return err(Status.InvalidMessage);
  const nonce = stored.subarray(0, nonceLen);
  const body = stored.subarray(nonceLen);
  try {
    const plain = xsalsa20poly1305(key, nonce).decrypt(body);
    if (plain.byteLength !== plainLen) return err(Status.InvalidMessage);
    return ok(plain);
  } catch {
    return err(Status.DecryptionError);
  }
}
