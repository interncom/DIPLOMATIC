// Public exports for module.

import { SyncClient } from "./client";
import crypto from "./crypto";
import {
  CachedEntDB,
  type CachedEntDBOptions,
  openEntDB,
  type OpenEntDBOptions,
} from "./entdb/cached";
import {
  entStateManager,
  isLiveEnt,
  isTombstone,
  normalizeTags,
  nullEntDB,
  revFromEntity,
  revFromHead,
} from "./entdb/entdb";
import { EntIDB } from "./entdb/idb";
import { openTreeEntDB, TreeEntDB } from "./entdb/tree";
import { EntDBMemory, type EntDBMemoryOptions } from "./entdb/memory";
import {
  useClient,
  useClientState,
  useClientXferState,
  useSyncOnResume,
} from "./react/useClient";
import useStateWatcher, {
  useStateWatcherSuspense,
} from "./react/useStateWatcher";
import {
  b64tob,
  b64urltob,
  btob64,
  btob64url,
  btoh,
  htob,
} from "./shared/binary";
import { Clock } from "./shared/clock";
import { type PageSeal, plainSeal } from "./shared/storage/btree/pageseal";
import { Decoder, Encoder } from "./shared/codec";
import { eidCodec, genSingletonEID } from "./shared/codecs/eid";
import { encodeEnt, entCodec } from "./shared/codecs/ent";
import { Status } from "./shared/consts";
import { Exim } from "./shared/crypto/exim";
import { hostHTTPTransport, HTTPTransport } from "./shared/http";
import { TypedEventEmitter } from "./shared/events";
import {
  asSealedMasterKey,
  MASTER_SEED_LEN,
  SEALED_MASTER_KEY_LEN,
  type SealedMasterKey,
} from "./shared/seed";
import {
  DateSpec,
  EntitiesQuery,
  EntityID,
  type EntRlm,
  HostHandle,
  ICrypto,
  IDateRange,
  IDeleteParams,
  IEntDB,
  IEntity,
  IEntRev,
  IEntRow,
  IHostConnectionInfo,
  IMessage,
  IMutateOp,
  type IOp,
  IStateManager,
  ITagRange,
  ITombstone,
  ITransport,
  IUpdateParams,
  TagSpec,
} from "./shared/types";
import { Enclave } from "./shared/crypto/enclave";
import type { BagManager } from "./shared/crypto/bagman";
import {
  asChildKey,
  asHostRlm,
  type ChildKey,
  type HostRlm,
  nullKDM,
  Purpose,
} from "./shared/crypto/derivation";
import type { PairRequest } from "./shared/crypto/pairing";
import type { BindPrior, PrfBound } from "./shared/crypto/prf";
import { nullStateManager, StateManager } from "./state";
import type { IRealm } from "./stores/realm";
import { IDBAccountStore } from "./stores/idb/account";
import { IDBStore, openIDBStore } from "./stores/idb/store";
import { MemoryStore } from "./stores/memory/store";
import { type BrowserStore, openStore } from "./stores/open";
import { SingletonStateManager } from "./shared/singleton";
import type {
  ApldState,
  Applier,
  HostSeqsUpdate,
  IClient,
  IDiplomaticClientState,
  IDiplomaticClientXferState,
  IHostRow,
  IStore,
  IStoredMessage,
  IStoredMessageData,
  IStoredMessageWrite,
  ListMsgsOpts,
  OpenAccount,
  ReconcileOpts,
  ReconcileReport,
  SetSeedOpts,
  StorageEngine,
} from "./types";
import {
  APLD_APPLIED,
  APLD_ERROR,
  APLD_PENDING,
  apldFromStored,
  isApldState,
  isPendingApply,
  isTerminalApplyFailure,
  setApld,
} from "./types";
import type { SyncProgressEvent } from "./progress";
import {
  defaultPeekProgressEvery,
  idleProgress,
  shouldEmitItemProgress,
} from "./progress";
import { PasskeySeedStore } from "./passkey/seed";
import { defaultWebAuthnRpId } from "./shared/webauthn/common";
import {
  DEFAULT_PRF_SALT,
  prfCapable,
  type PrfRp,
} from "./shared/webauthn/prf";
import {
  KEYRING_MAX,
  keyringCredIds,
  keyringKind,
  keyringLabel,
  PrfSeedStore,
} from "./passkey/prf-store";
import type {
  Keyring,
  KeyringEntry,
  KeyringRow,
  PersistKeyring,
  PrfSeedStoreOpts,
} from "./passkey/prf-store";
import type { PasskeySeedStoreOpts } from "./passkey/seed";
import { type BundleHost } from "./shared/codecs/bundleHost";
import { type IKDM } from "./shared/codecs/kdm";
import { asDHKEReq, asDHKEResp, DHKE_RESP_MIN } from "./shared/crypto/pairing";
import type { DHKEReq, DHKEResp } from "./shared/crypto/pairing";
import {
  checksumEntRevs,
  checksumSet,
  cmpBytes,
  encodeEntRev,
} from "./shared/checksum";
import {
  openDiplomaticClient,
  type OpenDiplomaticClientMainOptions,
  type OpenDiplomaticClientOptions,
  type OpenDiplomaticClientWorkerOptions,
  type OpenedDiplomaticClient,
} from "./openClient";
import { WorkerClient } from "./worker/client";
import type { WorkerClientOptions } from "./worker/client";
import type { WipeOpts } from "./types";
import type { ValStat } from "./shared/valstat";

/** Platform advertises largeBlob (not a guarantee the binding key has it). */
export { largeBlobCapable } from "./shared/webauthn/largeBlob";

export { webAuthnLastError } from "./shared/webauthn/common";

export {
  APLD_APPLIED,
  APLD_ERROR,
  APLD_PENDING,
  apldFromStored,
  asChildKey,
  asDHKEReq,
  asDHKEResp,
  asHostRlm,
  asSealedMasterKey,
  b64tob,
  b64urltob,
  btob64,
  btob64url,
  btoh,
  CachedEntDB,
  checksumEntRevs,
  checksumSet,
  Clock,
  cmpBytes,
  crypto,
  Decoder,
  DEFAULT_PRF_SALT,
  defaultPeekProgressEvery,
  defaultWebAuthnRpId,
  DHKE_RESP_MIN,
  eidCodec,
  Enclave,
  encodeEnt,
  encodeEntRev,
  Encoder,
  entCodec,
  EntDBMemory,
  EntIDB,
  EntitiesQuery,
  EntityID,
  entStateManager,
  Exim,
  genSingletonEID,
  hostHTTPTransport,
  htob,
  HTTPTransport,
  IDBAccountStore,
  IDBStore,
  idleProgress,
  IEntDB,
  IEntity,
  isApldState,
  isLiveEnt,
  isPendingApply,
  isTerminalApplyFailure,
  isTombstone,
  IStore,
  KEYRING_MAX,
  keyringCredIds,
  keyringKind,
  keyringLabel,
  MASTER_SEED_LEN,
  MemoryStore,
  normalizeTags,
  nullEntDB,
  nullKDM,
  nullStateManager,
  openDiplomaticClient,
  openEntDB,
  openIDBStore,
  openStore,
  openTreeEntDB,
  type PageSeal,
  PasskeySeedStore,
  plainSeal,
  prfCapable,
  PrfSeedStore,
  Purpose,
  revFromEntity,
  revFromHead,
  SEALED_MASTER_KEY_LEN,
  setApld,
  shouldEmitItemProgress,
  SingletonStateManager,
  StateManager,
  Status,
  SyncClient,
  TreeEntDB,
  TypedEventEmitter,
  useClient,
  useClientState,
  useClientXferState,
  useStateWatcher,
  useStateWatcherSuspense,
  useSyncOnResume,
  WorkerClient,
};

export type {
  ApldState,
  Applier,
  BagManager,
  BindPrior,
  BrowserStore,
  BundleHost,
  CachedEntDBOptions,
  ChildKey,
  DateSpec,
  DHKEReq,
  DHKEResp,
  EntDBMemoryOptions,
  EntRlm,
  HostHandle,
  HostRlm,
  HostSeqsUpdate,
  IClient,
  ICrypto,
  IDateRange,
  IDeleteParams,
  IDiplomaticClientState,
  IDiplomaticClientXferState,
  IEntRev,
  IEntRow,
  IHostConnectionInfo,
  IHostRow,
  IKDM,
  IMessage,
  IMutateOp,
  IOp,
  IRealm,
  IStateManager,
  IStoredMessage,
  IStoredMessageData,
  IStoredMessageWrite,
  ITagRange,
  ITombstone,
  ITransport,
  IUpdateParams,
  Keyring,
  KeyringEntry,
  KeyringRow,
  ListMsgsOpts,
  OpenAccount,
  OpenDiplomaticClientMainOptions,
  OpenDiplomaticClientOptions,
  OpenDiplomaticClientWorkerOptions,
  OpenedDiplomaticClient,
  OpenEntDBOptions,
  PairRequest,
  PasskeySeedStoreOpts,
  PersistKeyring,
  PrfBound,
  PrfRp,
  PrfSeedStoreOpts,
  ReconcileOpts,
  ReconcileReport,
  SealedMasterKey,
  SetSeedOpts,
  StorageEngine,
  SyncProgressEvent,
  TagSpec,
  ValStat,
  WipeOpts,
  WorkerClientOptions,
};
