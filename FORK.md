# johnhenry/celld

This is `johnhenry/celld`, a public fork of
[denoland/celld](https://github.com/denoland/celld) ("self-hosted, distributed
Durable Objects") under the same Apache-2.0 license. It exists because upstream
has had no maintainer activity since 2026-10-21 and pull requests are disabled,
while downstream users (notably Cellar, John Henry's self-hosted platform) need
fixes now. The problems behind the patches were reported upstream as issues
[#302](https://github.com/denoland/celld/issues/302),
[#303](https://github.com/denoland/celld/issues/303),
[#304](https://github.com/denoland/celld/issues/304),
[#305](https://github.com/denoland/celld/issues/305),
[#328](https://github.com/denoland/celld/issues/328) and
[#330](https://github.com/denoland/celld/issues/330).

It is a **drop-in replacement**: the binary is still called `celld`, and every
environment variable, flag, directory layout and storage format is unchanged.

## License

Apache-2.0, as upstream. `LICENSE` and `NOTICE` are kept intact. Per Apache-2.0
section 4(b), every file we change carries a "Modified by" note in its header
(for `Cargo.toml`, a comment on its first line; `Cargo.lock` is generated and
only its `celld` version line differs). The list of patches below is the
complete record of modifications.

## Branches, tags, versions

- `main` is "upstream v0.6.3 (8702f6d) plus our commits"; upstream history and
  tags are kept so the fork shares history with denoland/celld.
- Our builds report `0.6.3-cellr.N` (the `celld` crate version, so
  `celld --version` prints `celld 0.6.3-cellr.N`). The `cellr` suffix is
  historical and is kept
  so existing installs that validate the version string keep working; future
  releases may use another suffix. `N` increments with each release; the base
  part follows the upstream release we are based on. Release tags are
  `v0.6.3-cellr.N`.
- Rebasing onto a newer upstream release means resetting the base part
  (e.g. `0.6.4-cellr.1`) and replaying the patches.
- Patches are developed on `fix/<issue>-<slug>` branches and merged into `main`.

## Patches

| Version | Patch | Tests | Source |
| --- | --- | --- | --- |
| 0.6.3-cellr.1 | `LocalStore` (`crates/celld/local_store.rs`, the `celld dev` object store) keeps a small pool of configured SQLite connections for its lifetime instead of opening and closing one per operation: no per-operation WAL checkpoint, WAL delete, or directory fsync. Durability is unchanged (`synchronous=FULL`, WAL, 30 s busy timeout on every connection). A connection that hits a fatal SQLite error (I/O error, corrupt, not-a-database, read-only, disk full, out of memory, cannot open) is dropped along with the idle ones and reopened on the next operation. Fixes denoland/celld#330. | `cargo test -p celld --lib local_store` | Own implementation |
| 0.6.3-cellr.2 | `objects_listing`, a covering index over `(key, etag, modified_ms, attributes, length(body))`, created at open; `LocalStore::metadata(prefix)` bounds its scan to the key prefix instead of reading every row. A LIST no longer reads the bodies' overflow pages, so the ownership sample and the orphan-alarm scan stop re-reading the whole store. The index is an ordinary SQLite index: celld 0.6.3 opens and writes a store that has it (round trip verified). Fixes denoland/celld#328. | `cargo test -p celld --lib local_store` | Adapted from Cello (github.com/ryuzcorp/cello) commit 4695c31, Copyright Ryuz Corp, Apache-2.0 |
| 0.6.3-cellr.2 | `CELLD_FETCH_TIMEOUT_S` bounds the connect, a streamed request body and the wait for the response head, not the response body; a body that sends nothing for 60 s (the existing HTTP stream idle constant) still ends. Same variable, same default; no new env var. Before, a live stream (a feed, a proxied download) was cut at the budget. | unit tests; `tests/cellr/e2e/fetch-timeout.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit d0e4168, Copyright Ryuz Corp, Apache-2.0 |
| 0.6.3-cellr.2 | A handler that exhausts the V8 heap is terminated from the near-heap-limit callback ("Worker exceeded memory limit", 500) instead of running on with a slowly extended limit until the 300 s handler budget (celld 0.6.3 exited with SIGTRAP or hung for minutes); the isolate serves again once its heap drains. | `tests/cellr/e2e/heap.test.mjs` | Own implementation |
| 0.6.3-cellr.3 | The heap-exhaustion termination above ends a handler only at the hard limit: the first near-heap-limit call for a condemnation condemns the isolate and extends the limit (to twice the original), as celld 0.6.3 does, so a handler that needs more than the limit for a moment (a large body read whole, a large JSON parse) finishes; a call while the limit is already extended terminates the handler ("Worker exceeded memory limit", 500) and leaves it room to unwind (one more allocation as large as the limit). In 0.6.3-cellr.2 the first call terminated, which failed ordinary requests of a Worker whose resident heap sits near the limit (multi-MB uploads, downloads and API bodies through a large control-plane Worker). A call while that termination is still pending extends the limit by the 16 MB emergency reserve only, as celld 0.6.3 does for every call, not by another whole limit. Known limit: a tight loop around a native builtin (for example `for (;;) keep.push(JSON.parse(json))` over a JSON text of many small objects) can keep running after the termination is requested, because the request is never serviced inside that loop; it then grows by 16 MB per call (0.6.3-cellr.3; 128 MB before) until the process's memory runs out, as on celld 0.6.3. | `tests/cellr/e2e/heap.test.mjs` (a handler that needs about 1.5x the limit answers 200; one that never stops allocating still answers 500); unit tests in `js.rs` (`heap_limit_tests`) | Own implementation |
| 0.6.3-cellr.2 | A streamed Worker response goes out with its body's own length, as on workerd: a `FixedLengthStream`, a `ReadableStream` source with `expectedLength`, or an untouched host body (a `fetch()` response or an incoming request passed through, also after `tee()`) keeps its length, so it goes out sized and can be range-requested; the length is the one the body has, whatever `Content-Length` header the Worker set. Any other stream goes out chunked and whole, and a `Content-Length` the Worker set on it is ignored (0.6.3-cellr.3: in 0.6.3-cellr.2 that value was sent, so a longer body was cut short with the connection kept and a shorter one aborted the connection; this broke HTMLRewriter output of any page that had a `Content-Length`, and `new Response(r.body.pipeThrough(...), r)` or a `DecompressionStream` with the original headers). A HEAD answer keeps the Worker's own value, as workerd does. `HTMLRewriter.transform()` keeps the source's headers object, as on workerd; only the framing changes. Invalid values are dropped (chunked); 1xx, 204 and 304 never carry one. | wire tests in `main.rs`; `tests/cellr/e2e/streamed-length.test.mjs` (every route's framing, GET and HEAD, compared with a live workerd when `WORKERD` is set; same answers on compatibility dates 2025-06-01, 2026-10-01 and 2026-10-08) | Own implementation |
| 0.6.3-cellr.2 | `main.rs` `response()` labels JSON object/array bodies `application/json` and everything else `text/plain; charset=utf-8` (it labelled every body JSON, so JSON clients failed to parse plain-text errors). | unit tests in `main.rs` | Own implementation |
| 0.6.3-cellr.3 | Web Crypto key checks. `CryptoKey` state (type, algorithm, extractability, usages, material) lives in internal slots: the four properties are non-configurable accessors that answer frozen copies read from them, so neither mutating `key.algorithm` or `key.usages` nor redefining a property can change what an operation does; guest `new CryptoKey()` throws "Illegal constructor"; an object that only inherits from `CryptoKey.prototype` is not a key; node:crypto builds and reads keys through the same slots. A key does not structured-clone: `structuredClone()` (and so `postMessage()`) throws DataCloneError with workerd's message, as workerd does, so no copy of a key exists outside its slots. Every `crypto.subtle` operation checks, before any work and in workerd's order, that the requested algorithm is the key's and that the key lists the operation's usage (`wrapKey`, `unwrapKey` and `deriveKey` check their own usage, not `encrypt`/`decrypt`/`deriveBits`). `importKey`, `generateKey`, `deriveKey` and `unwrapKey` refuse usages the algorithm and key type cannot have and secret/private keys with none; a generated pair splits its usages per algorithm (an RSA-OAEP pair keeps `wrapKey`/`unwrapKey`) in workerd's order. node:crypto `KeyObject.export()` refuses a non-extractable key, as workerd does. ECDH/X25519 check the peer key's type, algorithm and curve. RSA-PSS sign and verify require `saltLength`, and verification uses it. Errors are workerd's (InvalidAccessError, SyntaxError, TypeError) with its messages, including the Web IDL argument errors (a missing algorithm, a non-`CryptoKey`, a non-BufferSource), AES-CBC/CTR IV lengths, non-extractable export, `digest` and `getRandomValues`; `NODE-ED25519` and `Ed25519` stay two algorithms, as on workerd 2026-10-23. Not taken from Cello: AES-KW, `oct` JWK import/export, raw EC keys, AES-GCM IVs other than 96/128 bits and 32/64-bit tags (features celld does not have yet), and the rest of Cello 90a436e (its structured-clone registry rewrite). | `tests/cellr/e2e/subtle-keys.test.mjs` (91 cases, answers recorded on workerd 2026-10-23); `tests/cellr/e2e/cello-crypto.test.mjs` (Cello's key-isolation conformance test and crypto corpus); `tests/cellr/e2e/node-keyobject.test.mjs`; all three compare with a live workerd when `WORKERD` is set | Adapted from Cello (github.com/ryuzcorp/cello) commits a77ec43, 703b088 and (`KeyObject.export()`) 90a436e, Copyright Ryuz Corp, Apache-2.0; the ECDH/X25519 peer-key checks and module-private operation helpers are our own |
| 0.6.3-cellr.3 | Web Crypto robustness. The paths that touch key bytes or key slots in `crypto.js` and node:crypto use built-ins captured when the isolate starts (JSON, WeakMap and Array methods, the typed-array and DataView accessors, Object helpers, the `Boolean`/`String`/`Number` conversions, the text codecs), never the globals a Worker can later replace or wrap; internal records that hold key material have a null prototype; key bytes reach the host ops as typed arrays beside the JSON arguments, never inside them; `deriveKey`, `wrapKey` and `unwrapKey` use the module's own import and export rather than the (replaceable) `SubtleCrypto.prototype` methods; generated keys take their bytes straight from the host's random op. So a Worker that replaces `JSON.stringify`, `WeakMap.prototype.get`, `Array.prototype.includes`, an iterator, a typed-array accessor, an `Object.prototype` getter, `Boolean` or `crypto.getRandomValues` sees no key bytes and cannot widen a key's usages or extractability, and crypto keeps working. `SubtleCrypto` methods check their receiver, throwing workerd's "Illegal invocation" TypeError synchronously, and `new SubtleCrypto()` throws "Illegal constructor", as on workerd. RSA-PSS `saltLength` is converted as workerd does (a Web IDL `long`: out-of-range values are a TypeError, NaN and infinities are 0, fractions truncate), a negative one is a DataError ("SaltLength for RSA-PSS must be non-negative ...") and one the key cannot hold is an OperationError ("key too small for signing with given digest and salt length"); the host signers use their fallible forms, so a signer error is an error, never a process abort. Out-of-range HKDF/PBKDF2/ECDH lengths, PBKDF2 iteration counts and HMAC key lengths are workerd's TypeError; HKDF refuses an over-long output before allocating it; RSA-OAEP failures are workerd's OperationError. node:crypto: `KeyObject.from()`, `export()`, `equals()` and `createPublicKey()` read a key's type and extractability from its slots; `toCryptoKey()` on a non-extractable key gives a non-extractable key whatever it is asked for; an `Hmac` built from a key keeps the key bytes out of every property of the object. | `tests/cellr/e2e/crypto-robust.test.mjs` (answers recorded on workerd 2026-10-23, compared live when `WORKERD` is set); `cargo test -p celld --lib js::crypto` | Own implementation |
| 0.6.3-cellr.3 | `celld dev --state DIR` (or `CELLD_DEV_STATE`, the flag wins) keeps the local state in DIR instead of `PROJECT/.celld/dev`; an empty or whitespace value is unset. The default is unchanged: it gets no marker file and `--clean` still deletes it by its `.celld/dev` suffix. An explicit directory is guarded: `celld dev` writes a `.celld-dev-state` marker into it, refuses to adopt a non-empty directory that has neither the marker nor a `celld dev` store (an `objects.sqlite3` that, opened read-only, has the store's tables: an empty or foreign file with that name does not count), and `--clean` deletes it only when the marker proves celld created it (a missing directory is already clean). `--clean` refuses a state directory that is a symbolic link, default or explicit: it deletes neither the link (which would report the state discarded while the data stays) nor the directory it points to. The file watcher ignores an in-project state directory, in either symlink spelling, so state writes never trigger a rebuild loop. `celld d1 --local` is not in 0.6.3, so there is no flag there. Fixes denoland/celld#302. | `cargo test -p celld --lib dev_tests`; `tests/cellr/e2e/state.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit 694395b, Copyright Ryuz Corp, Apache-2.0 (own environment variable name, no adoption marker for the default directory, existing stores adopted) |
| 0.6.3-cellr.3 | In `celld dev`, a successful compaction fold deletes the live epoch's L0 objects that the new L1 covers, so the store no longer grows by one object per committed write (celld 0.6.3 kept all of them: 2,002 L0 objects after 2,000 writes). The rule: coverage is the contiguous L1 chain from the epoch's first txid; an L0 is deleted only when it lies wholly inside it, and a paged epoch's marker object is kept. Only the dev store (`StorageBackend::Local`) trims; bucket backends keep their L0 objects as before. Best-effort: a failed list or delete is logged and retried by the next fold. No trim runs once a handoff has paused compaction, and a paged activation's handoff pauses compaction and waits out a running round (fold and trim) like the other handoffs, so the epoch's objects do not change under the L0-chain proof or the next activation's listing. Cello keeps a per-residency upload journal and deletes from it; this build lists the epoch instead (the dev store lists immediately), so objects left by an older run or a crash are trimmed too, and no journal state is added. Storage-format compatible: the restore planner takes the newest coverage from any level, so celld 0.6.3 opens a store this build compacted (round trip verified). Fixes denoland/celld#303. | `cargo test -p celld --lib live_l0_trim`; `tests/cellr/e2e/compaction.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit a10eebd, Copyright Ryuz Corp, Apache-2.0 (own implementation of the trim; same rule and scope) |
| 0.6.3-cellr.3 | `LocalStore` deletes a batch of keys (`delete_stream`, up to 256 keys) in one transaction instead of one fsynced commit per key, so a fold's L0 trim costs one WAL sync, not hundreds; a batch commits or fails whole. Its kept connections set `journal_size_limit` to 64 MB, so the `-wal` file is truncated back after a checkpoint instead of keeping the size of the largest transaction it ever held. | `cargo test -p celld --lib local_store` | Own implementation |
| 0.6.3-cellr.3 | Worker Loader: every external stub (`cloudflare:workers`, `node:*`) is built from the union of the names the main module and every sibling module import, so a sibling's named import (`RpcTarget`, `waitUntil`, `env`, ...) links although the main module does not import it, and a sibling's `import * as W` sees the whole surface. Before, the main module's stub won and the load failed with "does not provide an export named ...". Fixes denoland/celld#304. | `tests/cellr/e2e/loader-imports.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit 5a7db54, Copyright Ryuz Corp, Apache-2.0 |
| 0.6.3-cellr.3 | Worker Loader: a 101 WebSocket response from a loaded Worker keeps its `webSocket` across the loader fetch. Before, `op_loader_fetch` dropped the loaded Worker's socket, so the caller saw status 101 with `webSocket === null`. Now the socket is parked in a stash (`crates/celld/ws_registry.rs`) and the caller gets a join target for it, as for a Durable Object subrequest. The stash key is 128 random bits, unrelated to any socket id, and an entry is bound to the request that made the loader fetch (its isolate and request context): another request, of the same Worker or another, cannot claim it, and the entry stays for its own caller. Join targets (a loaded Worker's, a Durable Object's, a facet's) live in a harness-private map: no Response init member, WebSocket constructor argument or guest-set property names one, and none is readable from guest code. In that shape: a caller that returns the response to its own client keeps the direct route (the upgrade owns the loaded socket), and one that `accept()`s the client end gets a host pipe between the two sockets (`loaded_websocket_pipe`, `crates/celld/main/websocket.rs`); a 101 that the loaded Worker forwards from a Durable Object passes through as before. The parked socket holds the loaded Worker resident until it is released (even if the caller disposes of the loader stub), is released when either side closes or the caller's request retires, and an unclaimed one is dropped after 60 s. Open and released sockets are logged (`loaded_websocket` events). Known limit, unchanged: a stateless caller that `accept()`s a bound socket and relays it is closed when its request retires (also true of a Durable Object's socket); a Durable Object caller relays fine. Fixes denoland/celld#305. | `tests/cellr/e2e/ws-loader.test.mjs`; `tests/cellr/e2e/ws-loader-claim.test.mjs` (a target forged from the same Worker and from another, through every handle guest code has, claims nothing and the caller still gets its socket; a Durable Object's socket likewise; nothing on the caller's response exposes the target); `cargo test -p celld --lib loaded_stash` | Own implementation. Cello's fix for the same issue (commit f1df460) depends on its WebSocket join-token and ownership rewrite, which 0.6.3 does not have |
| 0.6.3-cellr.4 | The storage and RPC value serializer refuses a `CryptoKey` with a `DataCloneError`, as workerd does, instead of writing an inert husk of its public accessor getters. `structuredClone` already refused a key (fork patch: Web Crypto key checks, cellr.3) through a host brand on `CryptoKey.prototype`; but `state.storage.put`, service-binding/RPC arguments and return values, and a WebSocket attachment marshal through V8's raw `ValueSerializer` (`crates/celld/js/storage_ops.rs`), which serialized the key's accessor getters (public metadata only; no private key material ever crossed) and stored or transferred a useless husk. An app that did `try { put(key) } catch { fallback }` persisted the husk and skipped its fallback. The serializer now captures `CryptoKey.prototype` (and `DOMException`) once at isolate bootstrap, before user code runs and so beyond a Worker's reach (`crates/celld/js/bootstrap.rs`), and refuses any object whose prototype is that one; every other value, including a nested one, serializes exactly as before. A storage `put` throws the `DataCloneError` directly; the RPC seam turns the serializer's refusal into a `DataCloneError` as it already did for other uncloneable values. `structuredClone` is unchanged (its own delegate still refuses). | `tests/cellr/e2e/cryptokey-store.test.mjs` (storage.put of a key and of a nested key, and an RPC argument and return value, all throw DataCloneError and persist nothing; a normal value still serializes; compared with a live workerd when `WORKERD` is set) | Own implementation (not Cello's structured-clone registry rewrite, which 0.6.3 does not have) |

## Changes in 0.6.3-cellr.4

- Web Crypto: `state.storage.put`, service-binding/RPC arguments and return
  values, and WebSocket attachments refuse a `CryptoKey` with `DataCloneError`,
  as workerd does, instead of storing or transferring an inert husk of the
  key's public accessors (no private key material ever crossed). `structuredClone`
  already refused a key in cellr.3; this covers the paths that marshal through
  V8's raw `ValueSerializer`. A normal value still serializes unchanged.
- Test harness: `tests/cellr/e2e/workerd.mjs` translates a fixture's wrangler
  Durable Object bindings and `new_sqlite_classes` migrations into workerd
  config, so a Durable Object fixture (storage, DO RPC) runs on workerd for the
  parity comparison; a stateless fixture has no `durable_objects` and is
  unaffected.

## Changes in 0.6.3-cellr.3

- Heap exhaustion: the near-heap-limit handler now condemns and extends on its
  first call and terminates only on a second one, so a handler that briefly
  needs more than the limit finishes (fixes a regression in cellr.2).
- Web Crypto: `CryptoKey` internal slots and workerd-compatible algorithm,
  usage and argument checks across `crypto.subtle` and node:crypto key objects
  (adapted from Cello); keys do not structured-clone (DataCloneError, as on
  workerd); key paths use built-ins captured at isolate start, `SubtleCrypto`
  methods check their receiver, and RSA-PSS `saltLength` and out-of-range
  lengths answer as workerd does instead of aborting the process.
- `celld dev --state DIR` / `CELLD_DEV_STATE` (#302), live-epoch L0 trim in the
  dev store (#303), union-of-imports stubs for Worker Loader siblings (#304),
  and a loaded Worker's 101 keeps its `webSocket` (#305), handed only to the
  request that made the loader fetch.
- Streamed `Content-Length` as on workerd: a streamed body goes out with its
  own length or chunked, never with a `Content-Length` the Worker set (fixes
  truncated or aborted HTMLRewriter, `pipeThrough()` and `DecompressionStream`
  responses in cellr.2); HEAD answers keep the Worker's value.
- Dev store: batched deletes and a 64 MB WAL size limit in `LocalStore`; no L0
  trim while a handoff pauses compaction; `--state` adopts only a real store
  and `--clean` refuses a symlinked state directory.
- Heap: a call while a heap termination is pending extends the limit by 16 MB,
  not by another whole limit.
- e2e tests run with the glob `tests/cellr/e2e/*.test.mjs`; the Web Crypto and
  streamed-length comparisons run on workerd when `WORKERD` is set.

Behaviour that differs from celld 0.6.3 and is worth knowing when upgrading:

- A `fetch()` response body that sends nothing for 60 s fails the read (the
  HTTP stream idle limit). `CELLD_FETCH_TIMEOUT_S` bounds the connect, the
  request body and the wait for the response head, no longer the whole body.
- A plain-text error reply whose body is a bare JSON scalar (`"text"`, `42`,
  `true`, `null`) is labelled `text/plain; charset=utf-8`; only a JSON object
  or array is labelled `application/json`.
- A streamed Worker response whose body has a known length (a
  `FixedLengthStream`, an `expectedLength` source, an untouched `fetch()`
  body) goes out sized, as on workerd; celld 0.6.3 sent every streamed body
  chunked. A `Content-Length` the Worker set on any other stream is still not
  sent.

## Known differences from workerd

Web Crypto behaviour celld does not match yet (workerd 2026-10-23):

- `exportKey("raw", ecPublicKey)` answers the key's SPKI document; workerd
  answers the 65-byte uncompressed point.
- `exportKey("raw", ...)` of an EC private key or an RSA public key is not
  refused (workerd: InvalidAccessError); it answers the stored PKCS#8/SPKI
  document.
- AES-KW, `oct` JWK import and export (so `wrapKey("jwk", hmacOrAesKey)`),
  and ECDSA signing and verification on P-384 and P-521 are not supported
  (P-384/P-521 keys import, generate and derive).
- AES-CTR's `length` (counter bits) is not validated; AES and HMAC raw imports
  accept key lengths workerd refuses (for example a 56-bit AES key, an empty
  HMAC key); an HMAC `length` that is not a multiple of 8 is not kept.
- RSA-OAEP decryption failures are OperationError "RSA-OAEP failed
  encrypt/decrypt." without the library reason workerd sometimes appends.
- A `CryptoKey`'s four properties are non-configurable own accessors; on
  workerd they are configurable own data properties (both read the key's
  internal state, so redefining one changes nothing on either).
- node:crypto `KeyObject.toCryptoKey()` exists in celld; workerd throws "not
  implemented".

## Building

Requirements (from `Cargo.toml`, `Dockerfile` and the dependency tree):

- Rust >= 1.94.1 (`rust-version`); upstream's Dockerfile builds with 1.98.1.
  There is no `rust-toolchain.toml`. We build with nixpkgs rustc/cargo.
- A C toolchain (gcc): rusqlite builds a bundled SQLite, and `v8` links C++.
- Network access on the first build: the `v8` crate (152.1) downloads a prebuilt
  static `librusty_v8` archive from GitHub releases; no V8 build from source.

```sh
# on a NixOS builder
nix shell nixpkgs#rustc nixpkgs#cargo nixpkgs#gcc nixpkgs#gnumake \
  nixpkgs#protobuf nixpkgs#cmake nixpkgs#pkg-config nixpkgs#perl \
  nixpkgs#python3 nixpkgs#llvmPackages.libclang \
  --command cargo build --release --locked -p celld
# (set LIBCLANG_PATH to the libclang lib directory for bindgen)
# -> target/release/celld   (profile: fat LTO, opt-level "s", stripped)
```

`cargo test -p celld` runs the unit tests (object store, response labelling,
streamed framing); upstream's own `celld_internal_tests` suites are not in the
public repository. `tests/cellr/e2e/` holds black-box tests that boot `celld dev`
on a fixture (fetch timeout, streamed Content-Length, heap exhaustion, Web Crypto key checks, `--state`,
dev-store L0 trim, Worker Loader imports and WebSockets):
`CELLD=/path/to/celld nix shell nixpkgs#nodejs nixpkgs#esbuild --command node --test tests/cellr/e2e/*.test.mjs`
(use the glob: the directory form fails on Node 24).
Set `WORKERD` to a workerd binary (e.g. `node_modules/@cloudflare/workerd-linux-64/bin/workerd`) to also run
the Web Crypto fixtures on workerd and compare; without it those comparisons are skipped.

### Reference build

- A 16-thread, 12 GB, x86_64 NixOS machine: nixpkgs rustc/cargo 1.97.1, gcc 15.3,
  glibc 2.42. Needed in the shell beyond rustc/cargo/gcc: **gnumake**
  (tikv-jemalloc-sys runs `make`) and **libclang** (`LIBCLANG_PATH`, for
  bindgen). protoc was not needed.
- Cold release build (empty target dir, crates already downloaded): about
  4.5 minutes; the binary is about 66 MB, stripped.

### Release binary

The release asset `celld-x86_64-linux` is the build above with
`patchelf --set-interpreter /lib64/ld-linux-x86-64.so.2 --remove-rpath`, so it
does not point into one machine's `/nix/store` and runs wherever the stock celld
does (any glibc >= 2.39 system, or NixOS with nix-ld). It needs glibc 2.39
(symbol versions up to GLIBC_2.39) and libgcc_s. Install it as `celld` on the
PATH. `SHA256SUMS` accompanies each release.
