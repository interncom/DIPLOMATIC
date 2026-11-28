// PileDB checksum matches EntSqlite on the same ops.

import { bytesEqual } from "../../../shared/binary.ts";
import { PileDB } from "../../../shared/blockpile/piledb.ts";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { noble as crypto } from "../../../shared/crypto/noble.ts";
import { EntityID, IOp } from "../../../shared/types.ts";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { EntSqlite } from "./entdb.ts";

// eidAt builds an eid whose id ends with n and whose created time is ms.
function eidAt(n: number, ms: number): EntityID {
  const id = new Uint8Array(8);
  id[0] = n & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(ms) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

test("PileDB checksum matches EntSqlite", async () => {
  const pile = new PileDB();
  const sql = new EntSqlite(new Database(":memory:"));
  const note = eidAt(1, 1_000);
  const task = eidAt(2, 2_000);
  const bare = eidAt(3, 3_000);
  const ops: IOp[] = [
    { eid: note, off: 10, ctr: 1, type: "note", body: new Uint8Array([7]) },
    {
      eid: task,
      off: 20,
      ctr: 4,
      type: "task",
      pid: bare,
      tags: ["hot"],
      body: new Uint8Array([8]),
    },
    { eid: note, off: 30, ctr: 2 },
  ];
  const piled = await pile.apply(ops);
  const sqled = await sql.apply(ops);
  expect(piled.stats).toEqual([
    Status.Success,
    Status.Success,
    Status.Success,
  ]);
  expect(sqled.stats).toEqual([
    Status.Success,
    Status.Success,
    Status.Success,
  ]);

  const [pileSum, pileSt] = await pile.checksum(crypto);
  const [sqlSum, sqlSt] = await sql.checksum(crypto);
  expect(pileSt).toBe(Status.Success);
  expect(sqlSt).toBe(Status.Success);
  if (pileSum === undefined || sqlSum === undefined) throw new Error("sum");
  expect(bytesEqual(pileSum, sqlSum)).toBe(true);
  sql.close();
});
