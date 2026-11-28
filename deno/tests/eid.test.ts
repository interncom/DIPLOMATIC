import { assert, assertEquals } from "https://deno.land/std/testing/asserts.ts";
import { Decoder, Encoder } from "../../shared/codec.ts";
import { eidCodec, eidCreated, makeEID } from "../../shared/codecs/eid.ts";
import { Status } from "../../shared/consts.ts";

// sameTime checks eidCreated against a full decode of eid.
function sameTime(eid: Uint8Array) {
  const [decoded, decSt] = new Decoder(eid).readStruct(eidCodec);
  const [ms, gotSt] = eidCreated(eid);
  assertEquals(gotSt, decSt);
  if (decSt !== Status.Success || gotSt !== Status.Success) return;
  assertEquals(ms, decoded.ts.getTime());
}

Deno.test("eid roundtrip", async () => {
  const eidObj = {
    id: new Uint8Array(16).fill(0xdd),
    ts: new Date(987654321000),
  };
  const [_original, stat] = makeEID(eidObj);
  assertEquals(stat, Status.Success);
  if (stat !== Status.Success) return;

  const enc = new Encoder();
  enc.writeStruct(eidCodec, eidObj);
  const encoded = enc.result();
  const dec = new Decoder(encoded);
  const [decoded, status] = dec.readStruct(eidCodec);
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  assertEquals(decoded.id, eidObj.id);
  assertEquals(decoded.ts.getTime(), eidObj.ts.getTime());
  assertEquals(dec.done(), true);
});

Deno.test("eid decode invalid id length", () => {
  const enc = new Encoder();
  enc.writeVarBytes(new Uint8Array(8)); // Wrong id length
  enc.writeDate(new Date());
  const encoded = enc.result();
  const dec = new Decoder(encoded);
  const [result, status] = dec.readStruct(eidCodec);
  assertEquals(status, Status.Success); // Should succeed since varbytes can be any length, but makeEID would fail in practice
  if (status !== Status.Success) return;
  // But the id is wrong length, which is fine for codec but not for EntityID
  assertEquals(result.id.length, 8);
});

Deno.test("makeEID success", () => {
  const eidObj = {
    id: new Uint8Array(16).fill(0x11),
    ts: new Date(0),
  };
  const [eid, status] = makeEID(eidObj);
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  assert(eid.length > 16); // varbytes length + id + date varint
});

Deno.test("eidCreated matches a decoded eid", () => {
  const times = [
    0,
    1,
    987654321000,
    1_700_000_000_000,
    8_640_000_000_000_000,
  ];
  const lengths = [0, 1, 8, 16, 128];
  for (const ms of times) {
    for (const n of lengths) {
      const id = new Uint8Array(n);
      id[0] = 0x5a;
      const enc = new Encoder();
      const st = enc.writeStruct(eidCodec, { id, ts: new Date(ms) });
      assertEquals(st, Status.Success);
      const eid = enc.result();
      sameTime(eid);

      // A short prefix fails the same way as a full decode.
      for (let i = 0; i < eid.length; i++) sameTime(eid.subarray(0, i));
    }
  }
});

Deno.test("makeEID with empty id", () => {
  const eidObj = {
    id: new Uint8Array(0),
    ts: new Date(0),
  };
  const [eid, status] = makeEID(eidObj);
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  assertEquals(eid.length > 0, true);
});
