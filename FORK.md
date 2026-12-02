# johnhenry/celld

This is John Henry's public fork of [denoland/celld](https://github.com/denoland/celld)
("self-hosted, distributed Durable Objects"). It exists because upstream has
had no maintainer activity since 2026-10-21 and pull requests are disabled, and
downstream users need fixes now.

It is a **drop-in replacement**: the binary is still called `celld`, and every
environment variable, flag, directory layout and storage format is unchanged.
## License

Apache-2.0, as upstream. `LICENSE` and `NOTICE` are kept intact. Per Apache-2.0
section 4(b), every file we change carries a "Modified by" note in its header
(for `Cargo.toml`, a comment on its first line; `Cargo.lock` is generated and
only its `celld` version line differs). The list of patches below is the
complete record of modifications.

## Branches, tags, versions

- `upstream` remote: `https://github.com/denoland/celld`. History is seeded in
  full; `main` started at upstream tag `v0.6.3` (8702f6d) and is "upstream
  v0.6.3 plus our commits". Upstream tags are kept.
- Our builds are versioned `0.6.3-cellr.N` (the `celld` crate version, so
  `celld --version` reports it). `N` increments with each release; the base
  part follows the upstream release we are based on. Release tags are
  `v0.6.3-cellr.N`.
- Rebasing onto a newer upstream release means resetting the base part
  (`0.6.4-cellr.1`) and replaying the patches.
- Patches are developed on `fix/<issue>-<slug>` branches and merged into `main`.

## Patches

| Version | Patch | Fixes |
| --- | --- | --- |
| 0.6.3-cellr.1 | `LocalStore` (`crates/celld/local_store.rs`, the `celld dev` object store) keeps a small pool of configured SQLite connections for its lifetime instead of opening and closing one per operation: no per-operation WAL checkpoint, WAL delete, or directory fsync. Durability is unchanged (`synchronous=FULL`, WAL, 30 s busy timeout on every connection). A connection that hits a fatal SQLite error (I/O error, corrupt, not-a-database, read-only, disk full, out of memory, cannot open) is dropped along with the idle ones and reopened on the next operation. | denoland/celld#330 |

## Building

Requirements (from `Cargo.toml`, `Dockerfile` and the dependency tree):

- Rust >= 1.94.1 (`rust-version`); upstream's Dockerfile builds with 1.98.1.
  There is no `rust-toolchain.toml`. We build with nixpkgs rustc/cargo.
- A C toolchain (gcc): rusqlite builds a bundled SQLite, and `v8` links C++.
- Network access on the first build: the `v8` crate (152.1) downloads a prebuilt
  static `librusty_v8` archive from GitHub releases; no V8 build from source.
- protobuf (`protoc`), cmake, pkg-config, perl, python3 are available in the
  build shell; see the result of the build below for which are really needed.

```sh
# on a NixOS builder
nix shell nixpkgs#rustc nixpkgs#cargo nixpkgs#gcc nixpkgs#protobuf \
  nixpkgs#cmake nixpkgs#pkg-config nixpkgs#perl nixpkgs#python3 \
  --command cargo build --release --locked -p celld
# -> target/release/celld   (profile: fat LTO, opt-level "s", stripped)
```

`cargo test -p celld local_store` runs the object-store tests. (Upstream's own
`celld_internal_tests` suites are not in the public repository.)

### Recipe and timings (16 threads, 12 GB, NixOS, x86_64)

- nixpkgs rustc/cargo 1.97.1, gcc 15.3, glibc 2.42. Needed in the shell beyond
  rustc/cargo/gcc: **gnumake** (tikv-jemalloc-sys runs `make`) and
  **libclang** (`LIBCLANG_PATH`, for bindgen). protoc was not needed.
- Cold release build (empty target dir, crates already downloaded): **4 min 33 s**
  (`cargo build --release --locked -p celld`); the binary is 66 MB, stripped.
- Test build (`cargo test -p celld --lib local_store`): 3 min 40 s cold, 40 s warm.
- `celld --version` prints `celld 0.6.3-cellr.1`; `celld dev --help` works.

### Release binary

The release asset is the build above with `patchelf --set-interpreter
/lib64/ld-linux-x86-64.so.2 --remove-rpath`, so it does not point into one
machine's `/nix/store` and runs wherever the stock celld does (any glibc >= 2.39 system). It needs glibc 2.39 (symbol versions up to
GLIBC_2.39) and libgcc_s. Install it as `celld` on the PATH, or set `CELLD`.
