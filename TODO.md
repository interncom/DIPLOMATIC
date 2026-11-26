# TODOS

## Later

GENERAL
- Rearchitect Encoder/Decoder so that each primitive has an ICodecPrimitive (like ICodecStruct--maybe same) that holds both encoder and decoder for the primitive in one place
- Fix `// TODO:` in codebase

ARCH
CLIENT
- client override server skewed push rejection by adjusting local timestamp with host offset (no API change necessary)
- determine if it's a risk to allow arbitrary labels upon import (could be used to induce client to derive the keys necessary to hack a targeted host). maybe possible to compute only the pubkey without the privkey? could do that all within Enclave at least and only expose the pubKey
- split React portion into separate package?
- eliminate fileSaver dependency
- refactor sync. maybe with a formal state machine

ENTDB
- split EntDB into separate package?
- use eid index to optimize last()
- unit test with fake indexeddb
- potential: on one device, heads and local msgs store an eid idx. a pid is an idx into that same BytesDict. mint the raw eid at insert and append it, because creation time lives in the eid. idxs stay append-only for the life of that store. upload seal translates with get(idx). inbound apply needs the reverse map. the map can load beside first paint and must finish before msgs are processed, so the UI can render from dict-coded heads (type and tag dicts with them) and local msgs can mutate by idx first. the host, the sealed bag, and other devices keep raw eids. tags are the column that may not shrink. string hash keys are the end of the easy BytesDict wins.

ERRORS
- allow a ValStat to hold a list of Status codes, to capture the full stack (err can wrap an err(stat) return val) or is that too implementation specific? maybe better to have a location embedded within the status byte (or just more granular codes)
- (make a stringifier for status enum for console logs maybe)

TESTS
- test import/export at client level
- test HTTP client and server together
- test protocol client against binary test vector responses. make them thorough enough and can generate clients in other lanuages via LLM. can provide mock data in JSON (users, bags, ...)
- document tests, refactor, and ensure each serves a purpose
- load test and benchmark everything with 1mm synthesized operations (per-persona)

PERF
- stream data uploads from client (wire encoder to stream writer somehow)
- stream response downloads in client (wire Decoder to stream reader)
- check whether the indirection in encodeStruct causes a perf hit
- make a noble-based ICrypto implementation and benchmark against libsodium
