This repo has a few related projects in it, implementing the DIPLOMATIC protocol for securely syncing application data via untrusted cloud hosts.

## Style

Prefer terse variable names, even at the expense of immediate readability to an outsider. Someone who spends time with the code will learn to recognize them. This project is meant to be very compact. It won't have many collaborators. GLOSSARY.md defines the names to use. Follow it. Do not use the ! operator or `as any` in TypeScript to cheat and avoid the type system. Generally follow the style of code in the files you're working on.

Run `style.sh` in the root of the project to enforce style rules after completing your work.

Write the minimum amount of code you can to achieve the task without sacrificing clarity. Don't do "code golf" tricks to shorten the code, but look for refactors or even rearchitectures that would reduce LOC.

Do not introduce new jargon. Consult the human before coining a term. Use the names in GLOSSARY.md.

Capitalize acronyms in names (`BlobAPI`, not `BlobApi`).

## Change-Minimization

When implementing a change, there is sometimes a refactor that looks useful to do. Resist the urge to do it all together. We value keeping changes focused so that the commits are easy to read and understand. You can do the refactor in a follow-up commit.

## Terseness

To be useful this software must be trusted. To be trusted it must be understood. Therefore it is critical to keep the code compact. Long, explanatory variable and function names are _not_ desirable here. The more-often repeated a variable or function name is, the shorter it should be. Introduce these common, short names with a one-line comment that begins with the name. Rarely used variables, such as constants, can be relatively long and self-explanatory.

A short name still names the thing. Bare words like `Group` are too vague. Name the contents.

A single `BagManager` is `bagMgr`. Several are `bagMgrs`. Do not abbreviate either as `bags`; that name is the protocol envelope (`IBag`).

Do not abbreviate `notif` as `notf`.

## Function Documentation

Introduce each new function or method with a brief comment explaining in one line, what this function does in general and (if not obvious) in what situations you would use it. Use a grammatical sentence, but it's ok to elide bits that are implicit. Begin the comment with the function or variable name, Go-style. Keep that comment to one line. Do not restate the body. A special case goes in a one-line comment inside the function. For instance:

// gcd finds the greatest common divisor of two numbers.
function gcd(a, b) {
// A non-number has no divisor.
// ... implementation
}

When a comment glosses a short name, say what that name means. Write "dupe means a later bag of a msg already seen in this batch", not "dupe is a later bag".

## Chunk comments

Inside a function, put a brief one-line comment in front of each chunk so the steps can be scanned. Name what that chunk does. Leave a blank line before the comment. For instance:

// Validate authTS
const status = await validateAuthTimestamp(authTS, crypto, clock);

// Assign connID to this connection.
const [connID, idSt] = nextConnID(list.map((row) => row.connID));

## File Documentation

Start each file with a brief one-line comment describing the file's purpose. Use a grammatical sentence.

## Feedback

When given a general piece of feedback — a rule that should apply beyond the edit in front of you — make the requested change, and record the rule in this file. For example: "start files with a brief (1-line) comment describing the file's purpose."

## Pile files

Callers name each chunk as its own path. IndexedDB keeps one row per path, including one row per body block. Packing several of those paths into one file (`columns`, `blocks`, `tags`) is an optimization for a filesystem-like store. Do not fold IndexedDB rows that way.

## Types

Prefer branded types over raw Uint8Array bytes. Those bytes will need some explanation of their purpose so we might as well make it explicit with a branded type rather than relying on comments.

The numeric portion of a KDM is `index`. On a realm row, `prior` holds older indexes. A bag's position is `seq`.

## Exports

Do not re-export a symbol from a module that only imports it. Callers import it from the file that defines it. The only re-export surface is `web/src/index.ts`, the public package API.

## Security

When handling security-critical data like private keys, always ensure that they are zero-ed out ASAP to minimize the time window in which they can be caught by inspecting memory.

Never commit a change to any code in shared/crypto/ or web/test/enclave.test.ts yourself. The human must look at these.

## Bytes

Prefer a view (`subarray`) over a copy (`slice`). A view aliases the source buffer: bytes outside the view stay reachable on `.buffer`, and wiping either side wipes both. Copy when the caller will zero the source or the result, or when a view would keep secret bytes alive. `Encoder.writeBytes` copies because callers zero seeds and PRF output after encode.

Every varint and every varbytes field must have a maximum length. Check it on encode and on decode, and return `Status.VarLimitExceeded` when the value is longer. Do not add a varint or varbytes field without specifying that limit.

## Constraints

- Do not use typecasting `x as Type` in TypeScript.
- Do not use the `any` type in TypeScript.
- Do not use the TypeScript `!` operator.

## Host errors

Host implementations return `ValStat` instead of throwing. Catch a failure from the platform (filesystem, D1, R2) and return a `Status`. Do not use `throw` for control flow inside a host.

A failure is a `ValStat` from `shared/valstat.ts`. Do not return `undefined` to indicate an error. `undefined` is for a missing value, such as a get of an unset index. Do not invent a bespoke indicator (a `"bad"` string, a `kind` union, or another homemade flag) for an error a `Status` already names. Add a `Status` member in `shared/consts.ts` when none of the existing codes fit.

## Directory Structure

- `shared` holds common code. It's written in TypeScript, targeting deno.
- `shared/api` implements the fundamental API calls of the protocol (client- and server-side).
- `shared/codecs` hold binary encoders and decoders (codecs) for data structures.
- `shared/crypto` holds all sensitive cryptographic operations code. Including the Enclave, which is the only piece of code allowed to touch unencrypted master keys.
- `shared/http` holds code implementing the HTTP transport for the protocol.
- `shared/lpc` holds code implementing the LPC (local procedure call) transport.
- `shared/types.ts` defines TypeScript types used.
- `deno` has some deno platform-specific code, plus the tests for the shared deno code. Run those tests with `deno test --allow-net --allow-ffi --allow-env --allow-read=diplomatic.db,/tmp --allow-write=diplomatic.db,/tmp` from the `deno` dir. Use `deno bench` to run the benchmarks.
- `web` holds web client code, also written in TypeScript. Run tests from this dir using `npm test`.
- `web/src/entdb` implements EntDB, an application-layer object database built on top of the eventually-consistent ordered message relay implemented by DIPLOMATIC. It has both IndexedDB and in-memory implementations.
- `web/src/stores` implement data stores on both IndexedDB and in-memory, for data needed to use DIPLOMATIC + EntDB in a web client.
- `web/src/types.ts` has various TypeScript types specific to the web client.
- `cli` holds CLI client code and build configuration.
- `cli/src` contains the CLI client implementation for connecting to DIPLOMATIC hosts.
- `bun` holds Bun-specific utilities and crypto implementations, including the Bun host server. The Bun client (disk store, YubiKey ring) and the Bun host are different programs. Do not publish the host from the client entry.
- `pkg` publishes `@interncom/diplomatic`: the browser client, the node CLI, the host binary `diplomatic-host`, and the Bun client entry `./bun` (disk store and YubiKey ring). One install serves a web app and a TUI. `SyncClient` and the pairing helpers stay on `./web` until the shared client split. `pkg/bun` builds the Bun entry into `pkg/dist/bun`. It is not its own package. Run `bun install` then `bun run build` from `pkg`. Publish with `npm run publish-pkg` from the repo root (see Publishing).
- `demos` contains example usage of the DIPLOMATIC protocol, depending on the `pkg` module for imports.

## Checking Work

- Run tests before and after making changes to ensure you haven't broken anything.
    - `deno test --allow-net --allow-ffi --allow-env --allow-read=diplomatic.db,/tmp --allow-write=diplomatic.db,/tmp` from `deno` dir.
    - `npm test` from `web` dir.

- Check that TypeScript type-checks successfully with `npm run tsc` from `web` dir. That runs web tsc and the pkg CLI tsc gate (`pkg/tsconfig-cli.json`) that `bun run build` / publish uses. Web tsc alone is not sufficient — CLI tsc is a different config (no `strict`) and catches errors web tsc misses. Type errors and warnings are never acceptable.

- Run `bun install` then `bun run build` from `pkg`. That also builds the Bun client. Then `node check.mjs` from `pkg` (`prepublishOnly` / `publish.sh` also run it).

- Run the benchmarks before and after as well, to check for meaningful regressions.
    - `deno bench` from `deno` dir.

- Ensure that changes have not introduced new sensitive cryptographic operations outside the `shared/crypto` folder.
- Ensure that changes have not resulted in the unencrypted master seed (key) being accessible outside of the Enclave in `shared/crypto`.

## Publishing

Bump `pkg/package.json` `version` first (and commit). Then from the repo root:

    npm run publish-pkg

That publishes `@interncom/diplomatic` from `pkg`, including the Bun client entry. It `clean`s, `build`s, and runs `pkg/check.mjs` (CLI `tsc` is a hard gate) and runs `npm publish`. `check.mjs` also runs as `prepublishOnly`. `npm whoami` skips login when the session is still valid; otherwise `npm login` runs first. Both `npm login` and `npm publish` may print a URL — pass it to the human so they can open it on a device with their 2FA token. Wait for them to confirm before treating the step as done.
