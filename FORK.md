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

BUILD_RESULTS_PLACEHOLDER
