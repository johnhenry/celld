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
| 0.6.3-cellr.2 | A streamed Worker response keeps a valid single-integer `Content-Length` (explicit, or implied by a `FixedLengthStream` body, or passed through from `fetch()`), so it goes out sized instead of chunked and can be range-requested. Invalid values are dropped (chunked); 1xx, 204 and 304 never carry one. | wire tests in `main.rs`; `tests/cellr/e2e/streamed-length.test.mjs` | Own implementation |
| 0.6.3-cellr.2 | `main.rs` `response()` labels JSON object/array bodies `application/json` and everything else `text/plain; charset=utf-8` (it labelled every body JSON, so JSON clients failed to parse plain-text errors). | unit tests in `main.rs` | Own implementation |
| 0.6.3-cellr.3 | `celld dev --state DIR` (or `CELLD_DEV_STATE`, the flag wins) keeps the local state in DIR instead of `PROJECT/.celld/dev`; an empty or whitespace value is unset. The default is unchanged: it gets no marker file and `--clean` still deletes it by its `.celld/dev` suffix. An explicit directory is guarded: `celld dev` writes a `.celld-dev-state` marker into it, refuses to adopt a non-empty directory that has neither the marker nor a `celld dev` store (`objects.sqlite3`), and `--clean` deletes it only when the marker proves celld created it (a missing directory is already clean). The file watcher ignores an in-project state directory, in either symlink spelling, so state writes never trigger a rebuild loop. `celld d1 --local` is not in 0.6.3, so there is no flag there. Fixes denoland/celld#302. | `cargo test -p celld --lib dev_tests`; `tests/cellr/e2e/state.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit 694395b, Copyright Ryuz Corp, Apache-2.0 (own environment variable name, no adoption marker for the default directory, existing stores adopted) |
| 0.6.3-cellr.3 | In `celld dev`, a successful compaction fold deletes the live epoch's L0 objects that the new L1 covers, so the store no longer grows by one object per committed write (celld 0.6.3 kept all of them: 2,002 L0 objects after 2,000 writes). The rule: coverage is the contiguous L1 chain from the epoch's first txid; an L0 is deleted only when it lies wholly inside it, and a paged epoch's marker object is kept. Only the dev store (`StorageBackend::Local`) trims; bucket backends keep their L0 objects as before. Best-effort: a failed list or delete is logged and retried by the next fold. Cello keeps a per-residency upload journal and deletes from it; this build lists the epoch instead (the dev store lists immediately), so objects left by an older run or a crash are trimmed too, and no journal state is added. Storage-format compatible: the restore planner takes the newest coverage from any level, so celld 0.6.3 opens a store this build compacted (round trip verified). Fixes denoland/celld#303. | `cargo test -p celld --lib live_l0_trim`; `tests/cellr/e2e/compaction.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit a10eebd, Copyright Ryuz Corp, Apache-2.0 (own implementation of the trim; same rule and scope) |
| 0.6.3-cellr.3 | Worker Loader: every external stub (`cloudflare:workers`, `node:*`) is built from the union of the names the main module and every sibling module import, so a sibling's named import (`RpcTarget`, `waitUntil`, `env`, ...) links although the main module does not import it, and a sibling's `import * as W` sees the whole surface. Before, the main module's stub won and the load failed with "does not provide an export named ...". Fixes denoland/celld#304. | `tests/cellr/e2e/loader-imports.test.mjs` | Adapted from Cello (github.com/ryuzcorp/cello) commit 5a7db54, Copyright Ryuz Corp, Apache-2.0 |
| 0.6.3-cellr.3 | Worker Loader: a 101 WebSocket response from a loaded Worker keeps its `webSocket` across the loader fetch. Before, `op_loader_fetch` dropped the loaded Worker's socket, so the caller saw status 101 with `webSocket === null`. Now the socket is parked in a stash (`crates/celld/ws_registry.rs`) and the caller gets a join target for it, as for a Durable Object subrequest: a caller that returns the response to its own client keeps the direct route (the upgrade owns the loaded socket), and one that `accept()`s the client end gets a host pipe between the two sockets (`loaded_websocket_pipe`, `crates/celld/main/websocket.rs`); a 101 that the loaded Worker forwards from a Durable Object passes through as before. The parked socket holds the loaded Worker resident until it is released (even if the caller disposes of the loader stub), is released when either side closes or the caller's request retires, and an unclaimed one is dropped after 60 s. Open and released sockets are logged (`loaded_websocket` events). Known limit, unchanged: a stateless caller that `accept()`s a bound socket and relays it is closed when its request retires (also true of a Durable Object's socket); a Durable Object caller relays fine. Fixes denoland/celld#305. | `tests/cellr/e2e/ws-loader.test.mjs` | Own implementation. Cello's fix for the same issue (commit f1df460) depends on its WebSocket join-token and ownership rewrite, which 0.6.3 does not have |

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
on a fixture (fetch timeout, streamed Content-Length, heap exhaustion):
`CELLD=/path/to/celld nix shell nixpkgs#nodejs nixpkgs#esbuild --command node --test tests/cellr/e2e/*.test.mjs`
(use the glob: the directory form fails on Node 24).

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
