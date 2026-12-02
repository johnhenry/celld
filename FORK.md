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
  historical (this fork began as a private repository of that name) and is kept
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
| 0.6.3-cellr.3 | The heap-exhaustion termination above ends a handler only at the hard limit: the first near-heap-limit call for a condemnation condemns the isolate and extends the limit (to twice the original), as celld 0.6.3 does, so a handler that needs more than the limit for a moment (a large body read whole, a large JSON parse) finishes; a call while the limit is already extended terminates the handler ("Worker exceeded memory limit", 500) and leaves it room to unwind (one more allocation as large as the limit). In 0.6.3-cellr.2 the first call terminated, which failed ordinary requests of a Worker whose resident heap sits near the limit (multi-MB uploads, downloads and API bodies through a large control-plane Worker). | `tests/cellr/e2e/heap.test.mjs` (a handler that needs about 1.5x the limit answers 200; one that never stops allocating still answers 500) | Own implementation |
| 0.6.3-cellr.2 | A streamed Worker response keeps a valid single-integer `Content-Length` (explicit, or implied by a `FixedLengthStream` body, or passed through from `fetch()`), so it goes out sized instead of chunked and can be range-requested. Invalid values are dropped (chunked); 1xx, 204 and 304 never carry one. | wire tests in `main.rs`; `tests/cellr/e2e/streamed-length.test.mjs` | Own implementation |
| 0.6.3-cellr.2 | `main.rs` `response()` labels JSON object/array bodies `application/json` and everything else `text/plain; charset=utf-8` (it labelled every body JSON, so JSON clients failed to parse plain-text errors). | unit tests in `main.rs` | Own implementation |
| 0.6.3-cellr.3 | Web Crypto key checks. `CryptoKey` state (type, algorithm, extractability, usages, material) lives in internal slots: the properties are frozen copies read from them, so mutating `key.algorithm` or `key.usages` cannot change what an operation does; guest `new CryptoKey()` throws "Illegal constructor"; an object that only inherits from `CryptoKey.prototype` is not a key; node:crypto and `structuredClone` build and read keys through the same slots. Every `crypto.subtle` operation checks, before any work and in workerd's order, that the requested algorithm is the key's and that the key lists the operation's usage (`wrapKey`, `unwrapKey` and `deriveKey` check their own usage, not `encrypt`/`decrypt`/`deriveBits`). `importKey`, `generateKey`, `deriveKey` and `unwrapKey` refuse usages the algorithm and key type cannot have and secret/private keys with none; a generated pair splits its usages per algorithm (an RSA-OAEP pair keeps `wrapKey`/`unwrapKey`) in workerd's order. node:crypto `KeyObject.export()` refuses a non-extractable key, as workerd does. ECDH/X25519 check the peer key's type, algorithm and curve. RSA-PSS sign and verify require `saltLength`, and verification uses it. Errors are workerd's (InvalidAccessError, SyntaxError, TypeError) with its messages, including the Web IDL argument errors (a missing algorithm, a non-`CryptoKey`, a non-BufferSource), AES-CBC/CTR IV lengths, non-extractable export, `digest` and `getRandomValues`; `NODE-ED25519` and `Ed25519` stay two algorithms, as on workerd 2026-10-23. Not taken from Cello: AES-KW, `oct` JWK import/export, raw EC keys, AES-GCM IVs other than 96/128 bits and 32/64-bit tags (features celld does not have yet), and the rest of Cello 90a436e (its structured-clone registry rewrite). | `tests/cellr/e2e/subtle-keys.test.mjs` (91 cases, answers recorded on workerd 2026-10-23); `tests/cellr/e2e/cello-crypto.test.mjs` (Cello's key-isolation conformance test and crypto corpus); `tests/cellr/e2e/node-keyobject.test.mjs`; all three compare with a live workerd when `WORKERD` is set | Adapted from Cello (github.com/ryuzcorp/cello) commits a77ec43, 703b088 and (`KeyObject.export()`) 90a436e, Copyright Ryuz Corp, Apache-2.0; the ECDH/X25519 peer-key checks and module-private operation helpers are our own |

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
on a fixture (fetch timeout, streamed Content-Length, heap exhaustion, Web Crypto key checks):
`CELLD=/path/to/celld nix shell nixpkgs#nodejs nixpkgs#esbuild --command node --test tests/cellr/e2e/`.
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
