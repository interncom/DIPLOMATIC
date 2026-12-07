// page.ts seals pager pages with the bag secretbox, XSalsa20-Poly1305.

import { randomBytes } from "@noble/ciphers/webcrypto";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa";
import { pageBytes } from "../blockpile/btree/pager.ts";
import { Status } from "../consts.ts";
import { err, ok, type ValStat } from "../valstat.ts";

// The combined encrypt and decrypt helpers are async. Awaiting either
// commits an open IndexedDB transaction before the next request.

// nonceLen is the XSalsa20 nonce, in bytes. tagLen is the Poly1305 tag.
const nonceLen = 24;
const tagLen = 16;

// boxOver is the bytes the secretbox adds. The stored page stays pageBytes.
const boxOver = nonceLen + tagLen;

// pagePlain is the cache page. nonce || secretbox fits in pageBytes.
export const pagePlain = pageBytes - boxOver;

// sealPage returns nonce || secretbox under key. plain is left unchanged.
export function sealPage(
  key: Uint8Array,
  id: number,
  plain: Uint8Array,
): ValStat<Uint8Array> {
  if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
  if (plain.byteLength !== pagePlain) return err(Status.InvalidMessage);

  // A fresh nonce. Reusing one with this key would leak the plaintext xor.
  let nonce: Uint8Array;
  try {
    nonce = randomBytes(nonceLen);
  } catch {
    return err(Status.CryptoError);
  }
  try {
    const body = xsalsa20poly1305(key, nonce).encrypt(plain);
    if (nonceLen + body.byteLength !== pageBytes) {
      return err(Status.CryptoError);
    }
    const out = new Uint8Array(pageBytes);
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
  if (stored.byteLength !== pageBytes) return err(Status.InvalidMessage);
  const nonce = stored.subarray(0, nonceLen);
  const body = stored.subarray(nonceLen);
  try {
    const plain = xsalsa20poly1305(key, nonce).decrypt(body);
    if (plain.byteLength !== pagePlain) return err(Status.InvalidMessage);
    return ok(plain);
  } catch {
    return err(Status.DecryptionError);
  }
}
