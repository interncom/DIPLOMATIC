import { IClock } from "./clock.ts";
import { Decoder, Encoder } from "./codec.ts";
import { IAuthTimestamp } from "./codecs/authTimestamp.ts";
import type { IBagPeekItem } from "./codecs/peekItem.ts";
import { IUsageQuota } from "./codecs/usageQuota.ts";
import { APICallName, Status } from "./consts.ts";
import type { HostRlm } from "./crypto/derivation.ts";
import type { ValStat } from "./valstat.ts";

/** Identity seed brands — defined in seed.ts; re-exported for convenience. */
export type { MasterSeed, SealedMasterKey } from "./seed.ts";
export {
  asSealedMasterKey,
  MASTER_SEED_LEN,
  SEALED_MASTER_KEY_LEN,
} from "./seed.ts";

const entityIDSymbol = Symbol("EntityID");
export type EntityID = Uint8Array & { readonly [entityIDSymbol]: true };

export type SerializedContent = Uint8Array;

export interface IMsgEntBody<T = unknown> {
  // aid?: AppID // Optional app ID to distinguish data from different apps in same database? TODO: think this one through.
  pid?: EntityID; // Parent entity ID. Not necessarily of same type.
  /**
   * Optional multi-value tags for reverse multi-ref / label lookup (multiEntry-indexed).
   * Opaque strings; entDB does not parse semantics. Empty strings and duplicates are
   * dropped on apply. Omit or [] means no tags.
   */
  tags?: string[];
  body?: T;
}

export interface IMessageHead {
  // First on the wire so handlers can branch before reading the rest.
  // Empty or omitted means raw (untyped) body.
  typ?: string;

  // eid is an ID packed together with a created at timestamp for the entity.
  // The ID portion will generally be a random identifier.
  eid: EntityID;

  // [eid, clk] combined form a unique identifier of an entity.
  // This reduces the length required for eid to distinguish entities.
  // They only need to be distinct within the millisecond of creation (clk).

  // off is the number of milliseconds since entity creation (clk).
  off: number;

  // ctr is the prior max(ctr) + 1 for messages updating this entity.
  ctr: number;

  // len is the number of bytes in the message body (0 for deletes).
  len: number;

  // hsh is the blake3 hash of the message body.
  hsh?: Uint8Array;
}

// IMessage is the atomic unit of data in DIPLOMATIC.
// A message contains the metadata necessary for clients to sort messages and
// apply them in-order, producing a global, eventually-consistent data state
// across the distributed system.
// The header of the message contains that metadata.
// The body of a message (bod) contains application-specific information.
export interface IMessage extends IMessageHead {
  bod?: SerializedContent;
}

export interface IMessageWithHash extends IMessage {
  headHash: Hash;
}

// IOp is an update to application state.
// Each IOp is a complete overwrite of an "entity" specified by [eid, clk].
// It reuses the header information from a message to identify a specific
// entity, with created at timestamp embedded in the eid, and updated at
// timestamp encoded via the milliseconds offset from created at (off).
// An IOp additionally has type, pid, and tags fields for indexing the entity.
export interface IDeleteOp
  extends Omit<IMessageHead, "len" | "hsh" | "bod" | "typ"> {}
export interface IMutateOp<T = unknown>
  extends IDeleteOp, Omit<IMsgEntBody<T>, "body"> {
  type: string;
  body: T;
}
export type IOp = IDeleteOp | IMutateOp;

export function isDeleteOp(op: IOp): op is IDeleteOp {
  return !("type" in op);
}

export function isMutateOp(op: IOp): op is IMutateOp {
  return "type" in op;
}

const entRlmSymbol = Symbol("EntRlm");

/** Non-empty realm label on an ent or archived message. */
export type EntRlm = string & { readonly [entRlmSymbol]: true };

export interface IEntity<T = unknown> extends Omit<IMsgEntBody<T>, "body"> {
  type: string;
  eid: EntityID;
  updatedAt: Date;
  createdAt: Date;
  ctr: number;
  body: T;
  /** Realm label. Omitted for the default realm. */
  rlm?: EntRlm;
}

/**
 * Deleted eid's LWW frontier: eid + updatedAt + ctr only (no type/body/…).
 * Permanent — pruning would allow obsolete mutates to resurrect the ent.
 * `type?: never` is type-only so IEntity is not assignable to ITombstone.
 */
export interface ITombstone {
  eid: EntityID;
  updatedAt: Date;
  ctr: number;
  type?: never;
}

/** Live ent or tombstone (what the store holds per eid). */
export type IEntRow<T = unknown> = IEntity<T> | ITombstone;

/** Inclusive Date range unless excludeStart / excludeEnd. */
export type IDateRange = {
  start: Date;
  end: Date;
  excludeStart?: boolean;
  excludeEnd?: boolean;
};

/** Exact updatedAt or Date range. One shape per query. */
export type DateSpec =
  | Date
  | { range: IDateRange };

/** Lexicographic tag range. Inclusive unless excludeStart / excludeEnd. */
export type ITagRange = {
  start: string;
  end: string;
  excludeStart?: boolean;
  excludeEnd?: boolean;
};

/** Exact tag, lexicographic range, or prefix. One shape per query. */
export type TagSpec =
  | string
  | { range: ITagRange }
  | { prefix: string };

export type EntitiesQuery =
  | { type: string }
  | { type: string; pid: EntityID }
  | { type: string; tag: TagSpec }
  | { type: string; updatedAt: DateSpec };

/** Result of applying ops to EntDB. */
export type ApplyResult = {
  stats: Status[];
  /** Types whose rendered state may have changed (for app list invalidation). */
  types: Set<string>;
  /** Eids that successfully applied (for granular cache ingest). */
  eids: EntityID[];
};

export interface IEntDB {
  apply: (ops: IOp[]) => Promise<ApplyResult>;
  clear: () => Promise<Status>;
  /**
   * Live ent only. Tombstones and missing eids both yield undefined.
   * Use {@link getRow} when LWW / cache reconcile needs the frontier.
   */
  getEnt<T>(
    eid: EntityID,
  ): Promise<ValStat<IEntity<T> | undefined>>;
  /** Live ent or permanent tombstone. */
  getRow<T>(
    eid: EntityID,
  ): Promise<ValStat<IEntRow<T> | undefined>>;
  getEntities<T>(
    query: EntitiesQuery,
  ): Promise<ValStat<IEntity<T>[]>>;
  countEntities({ type }: { type: string }): Promise<ValStat<number>>;
  /**
   * Frontier checksum of all rows (live + tombstone): eid + updatedAt + ctr
   * (see encodeEntRev / checksumEntRevs). Not a content hash of bodies.
   */
  checksum(crypto: ICrypto): Promise<ValStat<Hash>>;
}

export interface IInsertParams<T> extends IMsgEntBody<T> {
  type: string;
  /** Optional 8-byte id material for the new eid; else random. */
  id?: Uint8Array;
}

/**
 * Revision of an ent used as the base for update/delete.
 * Apps almost always already hold this (the row being edited).
 */
export interface IEntRev {
  eid: EntityID;
  ctr: number;
  /** Last-write time of this rev (eid.ts + off of the latest msg for this eid). */
  updatedAt: Date;
}

export interface IUpdateParams<T> extends IMsgEntBody<T> {
  type: string;
  prior: IEntRev;
  /** Clock-skew recovery; default client-wide (usually true). */
  force?: boolean;
}

/** Prefer `{ prior }`; `{ eid }` loads prior from the message archive. */
export type IDeleteParams =
  | { prior: IEntRev; force?: boolean }
  | { eid: EntityID; force?: boolean };

/** One setBags outcome. Success carries the host seq in that bag's rlm. */
export type ISetBagResult =
  | { status: Status.Success; seq: number }
  | { status: Exclude<Status, Status.Success> };

export interface IStorage {
  addUser: (pubKey: PublicKey) => Promise<ValStat<void>>;
  hasUser: (pubKey: PublicKey) => Promise<ValStat<boolean>>;
  subMeta: (pubKey: PublicKey) => Promise<ValStat<ISubscriptionMetadata>>;
  /**
   * Store bags for a user. One result per input bag, same order.
   * An invalid rlm is InvalidParam for that bag; the others are still stored.
   * A body that cannot be written outside the row is StorageError for that
   * bag and no SQL row; the others are still stored.
   * Seqs are contiguous per rlm among stored bags, assigned atomically so
   * concurrent writers cannot claim the same seq in the same rlm.
   * Empty list succeeds with []. A SQL failure fails the call.
   */
  setBags: (
    pubKey: PublicKey,
    bags: IBag[],
  ) => Promise<ValStat<ISetBagResult[]>>;
  /**
   * Fetch ciphertext bodies for `seqs` in `rlm`.
   * Missing seqs are omitted. Empty `seqs` succeeds with [].
   */
  getBodies: (
    pubKey: PublicKey,
    rlm: HostRlm,
    seqs: number[],
  ) => Promise<ValStat<{ seq: number; bodyCph: Uint8Array }[]>>;
  /** Heads in `rlm` with seq greater than minSeq, ordered by seq. */
  listHeads: (
    pubKey: PublicKey,
    rlm: HostRlm,
    minSeq: number,
  ) => Promise<ValStat<IBagPeekItem[]>>;
}

export interface KeyPair {
  keyType: "ed25519";
  privateKey: PrivateKey;
  publicKey: PublicKey;
}

const derivationSeedSymbol = Symbol("DerivationSeed");
const publicKeySymbol = Symbol("PublicKey");
const privateKeySymbol = Symbol("PrivateKey");
const hostSpecificKeyPairSymbol = Symbol("HostSpecificKeyPair");
const hashSymbol = Symbol("Hash");

export type DerivationSeed = Uint8Array & {
  readonly [derivationSeedSymbol]: true;
};

export type PublicKey = Uint8Array & { readonly [publicKeySymbol]: true };
export type PrivateKey = Uint8Array & { readonly [privateKeySymbol]: true };
export type HostSpecificKeyPair = KeyPair & {
  readonly [hostSpecificKeyPairSymbol]: true;
};
export type Hash = Uint8Array & { readonly [hashSymbol]: true };

export interface IHostCrypto {
  // Imports an Ed25519 verify key. Reuse it across a batch of checks.
  importVerifyKey: (pubKey: PublicKey) => Promise<CryptoKey>;
  checkSigEd25519: (
    sig: Uint8Array,
    message: Uint8Array | string,
    verifyKey: CryptoKey,
  ) => Promise<boolean>;
}

/** BLAKE3 hash / MAC / KDF (noble: `key` XOR `context`, not both). */
export type Blake3Opts = {
  /** 32-byte MAC key. */
  key?: Uint8Array;
  /** KDF context (hardcoded, app-specific). */
  context?: Uint8Array | string;
};

export interface ICrypto extends IHostCrypto {
  genRandomBytes: (bytes: number) => Promise<Uint8Array>;
  gen256BitSecureRandomSeed: () => Promise<Uint8Array>;

  encryptXSalsa20Poly1305Combined: (
    plaintext: Uint8Array,
    key: Uint8Array,
  ) => Promise<Uint8Array>;
  decryptXSalsa20Poly1305Combined: (
    headerAndCipher: Uint8Array,
    key: Uint8Array,
  ) => Promise<Uint8Array>;
  deriveEd25519KeyPair: (derivationSeed: DerivationSeed) => Promise<KeyPair>;
  signEd25519: (
    message: Uint8Array | string,
    secKey: PrivateKey,
  ) => Promise<Uint8Array>;
  blake3: (data: Uint8Array, opts?: Blake3Opts) => Promise<Hash>;
}

export interface IProtoHost {
  storage: IStorage;
  crypto: IHostCrypto;
  notifier: IPushNotifier;
  clock: IClock;
}

export type PushReceiver = (data: Uint8Array) => void;
export interface IPushOpenResponse {
  send: (data: Uint8Array) => Status;
  shut: () => Status;
  status: Status;
}
export interface IPushNotifier {
  // open assigns a connID and delivers that assignment on recv.
  open(
    authTS: IAuthTimestamp,
    recv: PushReceiver,
    crypto: IHostCrypto,
    clock: IClock,
  ): Promise<IPushOpenResponse>;
  // connID, when it is not initConnID, is the listener to skip.
  push(pubKey: PublicKey, data: Uint8Array, connID?: number): void;
}
export interface IPushListener {
  // connID is the host-assigned id. initConnID until that assignment arrives.
  connID(): number;
  connect(
    authTS: IAuthTimestamp,
    recv: PushReceiver,
    onDisconnect?: () => void,
    onConnect?: () => void,
  ): Promise<Status>;
  connected(): boolean;
  disconnect(): void;
}

export interface IBagHeader {
  /** HostRLM. Covered by sig, with headCph. */
  rlm: HostRlm;
  /** Ed25519 over rlm ‖ headCph. First field on the wire. */
  sig: Uint8Array;
  kdm: Uint8Array;
}

export interface IBag extends IBagHeader {
  headCph: Uint8Array;
  bodyCph: Uint8Array;
}

export type EncodedBag = Uint8Array;

// For HTTP model, the host handle is a URL.
// For LPC (local procedure call), it's a host instance.
export type HostHandle = URL | IProtoHost;

export interface IHostConnectionInfo<Handle extends HostHandle> {
  handle: Handle;
  label: string;
  idx?: number;
}

// About 30 bytes.
export interface ISubscriptionMetadata {
  // Duration of subscrption term in milliseconds.
  // 0 indicates an indefinite term (either lifetime or pay-as-you-go).
  term: number;

  // Milliseconds since start of term.
  elapsed: number;

  // "static" usage, i.e. storage.
  stat: IUsageQuota;

  // "dynamic" usage, i.e. time (bandwidth, CPU time, ...).
  dyn: IUsageQuota;
}
export const nullSubMeta: ISubscriptionMetadata = {
  term: 0,
  elapsed: 0,
  stat: { quota: 0 },
  dyn: { quota: 0 },
};

export interface IHostMetadata {
  subscription: ISubscriptionMetadata;
  clockOffset: number;
}

export interface ITransport {
  call: (name: APICallName, enc: Encoder) => Promise<ValStat<Decoder>>;
  listener: IPushListener;
}

export interface IStateManager {
  apply: (msgs: IMessage[]) => Promise<Status[]>;
  /** Drop local application state and notify subscribers. */
  clear: () => Promise<Status>;
  /**
   * Notify type subscribers without applying msgs (e.g. after a peer thread
   * updated shared application state in IndexedDB).
   */
  notify: (types: Iterable<string>) => void;
  /**
   * Hold type notifies until releaseNotify. A drain uses this so one pull
   * batch paints once. Mem still updates on each apply.
   */
  holdNotify?: () => void;
  /** Deliver the notifies held since holdNotify. */
  releaseNotify?: () => void;
  /**
   * Peer wrote durable application state for these eids (e.g. sync worker).
   * With CachedEntDB: pull those eids from durable; type-level UI notifies
   * fire only if mem changed.
   */
  refresh: (
    eids: Iterable<EntityID>,
    pages?: readonly number[],
    gen?: number,
  ) => Promise<void>;
  on: (type: string, listener: () => void) => void;
  off: (type: string, listener: () => void) => void;
}

// Messages are either upserts (update/insert) or deletes.
export interface IUpsertMessage extends IMessage {
  bod: SerializedContent;
}

// A delete is just a message with no body (and thus len = 0).
export interface IDeleteMessage extends Omit<IMessage, "bod"> {
  len: 0;
}
