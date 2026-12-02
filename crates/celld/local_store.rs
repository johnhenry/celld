// Copyright 2026 Deno Land Inc. Apache-2.0 license.
// Modified by John Henry (johnhenry/celld fork), 2026: keep SQLite connections for the
// life of the store instead of one per operation (denoland/celld#330); covering listing
// index with a prefix-bounded LIST (denoland/celld#328); a batch of deletes is one
// transaction, and the WAL is truncated back to a size limit after checkpoints. See FORK.md.
// Portions from Cello (github.com/ryuzcorp/cello, commit 4695c31, "dev: answer local LISTs
// from a covering index over a prefix range"): Modified by ryuzcorp (ryuzcorp/celld),
// Copyright Ryuz Corp, Apache-2.0.

//! The persistent object store for `celld dev`.
//!
//! The development supervisor and its node are separate processes, and both
//! write the fleet store during a reload. SQLite supplies the cross-process
//! transaction that a directory of files cannot: a conditional update checks
//! its ETag and installs the new object in one commit. This backend is local to
//! one development machine. It is not a shared-filesystem production mode.

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream};
use futures_util::FutureExt as _;
use futures_util::StreamExt as _;
use object_store::list::{PaginatedListOptions, PaginatedListResult, PaginatedListStore};
use object_store::path::Path;
use object_store::{
    Attribute, AttributeValue, Attributes, Error, GetOptions, GetResult, GetResultPayload,
    ListResult, MultipartUpload, ObjectMeta, ObjectStore, PutMode, PutMultipartOptions, PutOptions,
    PutPayload, PutResult,
};
use rusqlite::{params, Connection, OptionalExtension as _, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fmt;
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

const STORE: &str = "celld development store";

/// How many idle connections the store keeps. Writes are serialized by
/// SQLite, so more than a few idle connections buy nothing; a burst that needs
/// more opens extra connections and the surplus is closed on return.
const MAX_IDLE_CONNECTIONS: usize = 4;

/// What SQLite truncates the WAL back to when it restarts it after a
/// checkpoint. Without a limit the `-wal` file keeps the size of the largest
/// transaction it ever held (a large object, a burst while a reader blocked
/// the checkpoint) for the life of the store.
const JOURNAL_SIZE_LIMIT_BYTES: i64 = 64 * 1024 * 1024;

/// Keys deleted in one transaction by `delete_stream`. One commit (one WAL
/// sync) per batch instead of one per key: a compaction's L0 trim deletes up
/// to a few hundred objects at once.
const DELETE_BATCH_KEYS: usize = 256;

#[derive(Clone, Debug)]
pub(crate) struct LocalStore {
    database: PathBuf,
    /// Connections kept for the life of the store (denoland/celld#330). Opening
    /// and closing one per operation made every close the last close, so SQLite
    /// checkpointed the WAL, synced the database and deleted `-wal` and `-shm`
    /// each time, and synced the directory when the next operation recreated
    /// the WAL. Every connection is configured the same way (WAL,
    /// `synchronous=FULL`, busy timeout), so durability is unchanged.
    idle: Arc<Mutex<Vec<Connection>>>,
    /// Connections opened over the store's lifetime, for tests.
    opened: Arc<AtomicUsize>,
}

/// A failure inside one operation: either SQLite's own error, which tells the
/// store whether the connection is still usable, or one the operation chose.
enum OperationError {
    Sqlite(rusqlite::Error),
    Store(Error),
}

impl From<rusqlite::Error> for OperationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<Error> for OperationError {
    fn from(error: Error) -> Self {
        Self::Store(error)
    }
}

/// Whether a SQLite error leaves the connection unusable, so it must be
/// discarded and reopened instead of being handed to the next operation.
fn is_fatal(error: &rusqlite::Error) -> bool {
    use rusqlite::ErrorCode::{
        CannotOpen, DatabaseCorrupt, DiskFull, NotADatabase, OutOfMemory, ReadOnly, SystemIoFailure,
    };
    matches!(
        error.sqlite_error_code(),
        Some(
            DatabaseCorrupt
                | NotADatabase
                | SystemIoFailure
                | CannotOpen
                | ReadOnly
                | DiskFull
                | OutOfMemory
        )
    )
}

#[derive(Debug)]
struct StoredObject {
    key: String,
    body: Vec<u8>,
    size: u64,
    etag: i64,
    modified_ms: i64,
    attributes: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredAttribute {
    kind: String,
    name: Option<String>,
    value: String,
}

impl StoredObject {
    /// One row of the listing query: the body is never read, only its
    /// length, which the covering index answers without the row.
    fn from_listing_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(StoredObject {
            key: row.get(0)?,
            body: row.get(1)?,
            size: row.get(5)?,
            etag: row.get(2)?,
            modified_ms: row.get(3)?,
            attributes: row.get(4)?,
        })
    }
}

/// The exclusive upper bound of a byte-prefix range: the prefix with its last
/// byte incremented, so every string starting with the prefix sorts below it.
/// `None` for an empty prefix: the range runs to the end of the table. Byte
/// math, not UTF-8 math (UTF-8 never holds 0xFF, so the last byte always
/// increments); the caller CASTs the bytes back to TEXT, so the bound need not
/// be a valid string.
fn prefix_upper(prefix: &str) -> Option<Vec<u8>> {
    let mut bound = prefix.as_bytes().to_vec();
    let last = bound.last_mut()?;
    *last = last.wrapping_add(1);
    Some(bound)
}

/// The listing statement `metadata()` prepares, shared with the plan test: the
/// test EXPLAINs exactly this string, so a regression to the unprefixable full
/// scan fails there. `bounded` selects the prefix-range form.
fn listing_sql(bounded: bool) -> &'static str {
    if bounded {
        // The upper bound is bytes, not necessarily UTF-8, so it rides as a
        // BLOB and is CAST back to TEXT: a BLOB bound would compare by storage
        // class (every TEXT sorts before any BLOB) and filter nothing.
        "SELECT key, CAST(X'' AS BLOB), etag, modified_ms, attributes, length(body)
         FROM objects WHERE key >= ?1 AND key < CAST(?2 AS TEXT) ORDER BY key"
    } else {
        "SELECT key, CAST(X'' AS BLOB), etag, modified_ms, attributes, length(body)
         FROM objects WHERE key >= ?1 ORDER BY key"
    }
}

/// Whether `database` is a `celld dev` store: a SQLite database that has the
/// store's `objects` table (with its columns) and its `store_sequence` table.
/// Opened read-only and never created, so asking about a path changes nothing
/// there; a missing file, an empty one (a `touch`), a file that is not SQLite
/// and another program's database all answer false.
pub(crate) fn is_store(database: &FsPath) -> bool {
    use rusqlite::OpenFlags;
    if !database.is_file() {
        return false;
    }
    let Ok(connection) = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    let tables = connection.query_row(
        "SELECT count(*) FROM sqlite_master
         WHERE type = 'table' AND name IN ('objects', 'store_sequence')",
        [],
        |row| row.get::<_, i64>(0),
    );
    if !matches!(tables, Ok(2)) {
        return false;
    }
    let columns: rusqlite::Result<BTreeSet<String>> = connection
        .prepare("SELECT name FROM pragma_table_info('objects')")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect()
        });
    columns.is_ok_and(|columns| {
        ["key", "body", "etag", "modified_ms", "attributes"]
            .iter()
            .all(|column| columns.contains(*column))
    })
}

impl LocalStore {
    pub(crate) fn open(database: impl AsRef<FsPath>) -> object_store::Result<Self> {
        let database = database.as_ref().to_path_buf();
        let store = Self {
            database,
            idle: Arc::new(Mutex::new(Vec::new())),
            opened: Arc::new(AtomicUsize::new(0)),
        };
        store.with_connection(|connection| {
            connection.pragma_update(None, "journal_mode", "WAL")?;
            connection.execute_batch(
                "CREATE TABLE IF NOT EXISTS objects (
                   key TEXT PRIMARY KEY,
                   body BLOB NOT NULL,
                   etag INTEGER NOT NULL,
                   modified_ms INTEGER NOT NULL,
                   attributes TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS store_sequence (
                   singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                   next_etag INTEGER NOT NULL
                 );
                 INSERT OR IGNORE INTO store_sequence(singleton, next_etag) VALUES (1, 1);
                 -- The listing query selects exactly these columns, so the
                 -- store answers a LIST from this index without touching a
                 -- row's overflow pages (`etag` and the rest sit behind
                 -- `body` in the row). It is an ordinary index: a store that
                 -- has it still opens and works in celld 0.6.3.
                 CREATE INDEX IF NOT EXISTS objects_listing
                   ON objects(key, etag, modified_ms, attributes, length(body));",
            )?;
            Ok(())
        })?;
        Ok(store)
    }

    fn connect(&self) -> object_store::Result<Connection> {
        let connection = Connection::open(&self.database).map_err(db_error)?;
        configure_connection(&connection)?;
        self.opened.fetch_add(1, Ordering::Relaxed);
        Ok(connection)
    }

    /// Run `operation` on a kept connection, opening one only when none is
    /// idle. The connection goes back for the next operation unless SQLite
    /// reported a failure that leaves it unusable; then it, and every idle
    /// connection (they share the file that failed), is dropped and the next
    /// operation reopens.
    fn with_connection<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T, OperationError>,
    ) -> object_store::Result<T> {
        let kept = self.idle.lock().unwrap().pop();
        let mut connection = match kept {
            Some(connection) => connection,
            None => self.connect()?,
        };
        let result = operation(&mut connection);
        let fatal = matches!(&result, Err(OperationError::Sqlite(error)) if is_fatal(error));
        if fatal {
            self.idle.lock().unwrap().clear();
        } else {
            let mut idle = self.idle.lock().unwrap();
            if idle.len() < MAX_IDLE_CONNECTIONS {
                idle.push(connection);
            }
        }
        result.map_err(|error| match error {
            OperationError::Sqlite(error) => db_error(error),
            OperationError::Store(error) => error,
        })
    }

    /// Delete `keys` in one transaction.
    fn delete_keys(&self, keys: &[String]) -> object_store::Result<()> {
        self.with_connection(|connection| {
            let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            {
                let mut delete = transaction.prepare_cached("DELETE FROM objects WHERE key = ?1")?;
                for key in keys {
                    delete.execute([key])?;
                }
            }
            transaction.commit()?;
            Ok(())
        })
    }

    fn read(&self, key: &str) -> object_store::Result<StoredObject> {
        self.with_connection(|connection| {
            Ok(connection
                .query_row(
                    "SELECT key, body, etag, modified_ms, attributes, length(body)
                     FROM objects WHERE key = ?1",
                    [key],
                    |row| {
                        Ok(StoredObject {
                            key: row.get(0)?,
                            body: row.get(1)?,
                            size: row.get(5)?,
                            etag: row.get(2)?,
                            modified_ms: row.get(3)?,
                            attributes: row.get(4)?,
                        })
                    },
                )
                .optional()?)
        })?
        .ok_or_else(|| not_found(key))
    }

    /// The rows under one byte-prefix, in key order, without reading any body.
    /// The range bounds the index scan to the prefix; each caller keeps its own
    /// prefix check, so the SQL bound only ever narrows what that check would
    /// keep anyway.
    fn metadata(&self, prefix: &str) -> object_store::Result<Vec<StoredObject>> {
        self.with_connection(|connection| {
            let upper = prefix_upper(prefix);
            let mut statement = connection.prepare(listing_sql(upper.is_some()))?;
            let rows = match upper {
                Some(upper) => statement.query_map(
                    params![prefix, upper.as_slice()],
                    StoredObject::from_listing_row,
                ),
                None => statement.query_map(params![prefix], StoredObject::from_listing_row),
            }?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    fn put_sync(
        &self,
        key: String,
        body: Bytes,
        options: PutOptions,
    ) -> object_store::Result<PutResult> {
        let attributes = encode_attributes(&options.attributes)?;
        let modified_ms = crate::asyncrt::wall_ms();
        self.with_connection(|connection| {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = transaction
                .query_row("SELECT etag FROM objects WHERE key = ?1", [&key], |row| {
                    row.get::<_, i64>(0)
                })
                .optional()?;
            match options.mode {
                PutMode::Overwrite => {}
                PutMode::Create if current.is_some() => return Err(already_exists(&key).into()),
                PutMode::Create => {}
                PutMode::Update(version) => {
                    let current = current.map(|etag| etag.to_string());
                    if current.as_deref().is_none()
                        || version.e_tag.as_deref() != current.as_deref()
                    {
                        return Err(precondition(&key).into());
                    }
                }
            }
            let etag = transaction.query_row(
                "UPDATE store_sequence SET next_etag = next_etag + 1
                 WHERE singleton = 1 RETURNING next_etag - 1",
                [],
                |row| row.get::<_, i64>(0),
            )?;
            transaction.execute(
                "INSERT INTO objects(key, body, etag, modified_ms, attributes)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(key) DO UPDATE SET
                   body = excluded.body,
                   etag = excluded.etag,
                   modified_ms = excluded.modified_ms,
                   attributes = excluded.attributes",
                params![key, body.as_ref(), etag, modified_ms, attributes],
            )?;
            transaction.commit()?;
            Ok(PutResult {
                e_tag: Some(etag.to_string()),
                version: None,
            })
        })
    }

    fn copy_sync(&self, from: &str, to: &str, create: bool) -> object_store::Result<()> {
        let source = self.read(from)?;
        let attributes = decode_attributes(&source.attributes)?;
        self.put_sync(
            to.to_string(),
            source.body.into(),
            PutOptions {
                mode: if create {
                    PutMode::Create
                } else {
                    PutMode::Overwrite
                },
                attributes,
                ..PutOptions::default()
            },
        )?;
        Ok(())
    }
}

fn configure_connection(connection: &Connection) -> object_store::Result<()> {
    // `synchronous` is connection-local. Setting it only while the schema is
    // created leaves later writes at the bundled SQLite default, so a build
    // configuration can silently weaken the development store's durability.
    connection
        .pragma_update(None, "synchronous", "FULL")
        .map_err(db_error)?;
    connection
        .pragma_update(None, "journal_size_limit", JOURNAL_SIZE_LIMIT_BYTES)
        .map_err(db_error)?;
    connection
        .busy_timeout(Duration::from_secs(30))
        .map_err(db_error)
}

impl fmt::Display for LocalStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "LocalStore({})", self.database.display())
    }
}

#[async_trait]
impl ObjectStore for LocalStore {
    async fn put_opts(
        &self,
        location: &Path,
        payload: PutPayload,
        options: PutOptions,
    ) -> object_store::Result<PutResult> {
        let store = self.clone();
        let key = location.to_string();
        let body: Bytes = payload.into();
        crate::asyncrt::blocking(move || store.put_sync(key, body, options))
            .await
            .map_err(db_error)?
    }

    async fn put_multipart_opts(
        &self,
        location: &Path,
        options: PutMultipartOptions,
    ) -> object_store::Result<Box<dyn MultipartUpload>> {
        Ok(Box::new(LocalUpload {
            store: self.clone(),
            location: location.clone(),
            attributes: options.attributes,
            parts: Arc::new(Mutex::new(Vec::new())),
        }))
    }

    async fn get_opts(
        &self,
        location: &Path,
        options: GetOptions,
    ) -> object_store::Result<GetResult> {
        let store = self.clone();
        let key = location.to_string();
        let object = crate::asyncrt::blocking(move || store.read(&key))
            .await
            .map_err(db_error)??;
        let meta = object_meta(&object)?;
        options.check_preconditions(&meta)?;
        let full = 0..object.body.len() as u64;
        let range = match options.range {
            Some(range) => range.as_range(full.end).map_err(db_error)?,
            None => full,
        };
        let body = Bytes::from(object.body).slice(range.start as usize..range.end as usize);
        Ok(GetResult {
            payload: GetResultPayload::Stream(stream::once(async move { Ok(body) }).boxed()),
            meta,
            range,
            attributes: decode_attributes(&object.attributes)?,
        })
    }

    /// Deletes in batches, one transaction each, instead of one fsynced
    /// commit per key (the default deletes key by key). A batch commits or
    /// fails whole; a failed batch reports the error for each of its keys.
    /// Deleting a missing key is not an error, as for `delete`.
    fn delete_stream<'a>(
        &'a self,
        locations: BoxStream<'a, object_store::Result<Path>>,
    ) -> BoxStream<'a, object_store::Result<Path>> {
        locations
            .chunks(DELETE_BATCH_KEYS)
            .then(move |batch| {
                let store = self.clone();
                async move {
                    let keys: Vec<String> = batch
                        .iter()
                        .filter_map(|location| location.as_ref().ok())
                        .map(|location| location.to_string())
                        .collect();
                    let deleted = if keys.is_empty() {
                        Ok(())
                    } else {
                        crate::asyncrt::blocking(move || store.delete_keys(&keys))
                            .await
                            .map_err(db_error)
                            .and_then(|result| result)
                    };
                    let failure = deleted.err().map(|error| error.to_string());
                    stream::iter(batch.into_iter().map(move |location| {
                        let location = location?;
                        match &failure {
                            None => Ok(location),
                            Some(message) => Err(message_error(message.clone())),
                        }
                    }))
                }
            })
            .flatten()
            .boxed()
    }

    async fn delete(&self, location: &Path) -> object_store::Result<()> {
        let store = self.clone();
        let key = location.to_string();
        crate::asyncrt::blocking(move || {
            store.with_connection(|connection| {
                connection.execute("DELETE FROM objects WHERE key = ?1", [&key])?;
                Ok(())
            })
        })
        .await
        .map_err(db_error)?
    }

    fn list(&self, prefix: Option<&Path>) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
        let prefix = prefix.cloned();
        let result = self
            .metadata(prefix.as_ref().map_or("", |prefix| prefix.as_ref()))
            .and_then(|objects| {
                objects
                    .into_iter()
                    .map(|object| object_meta(&object))
                    .filter(|meta| {
                        meta.as_ref().map_or(true, |meta| {
                            prefix.as_ref().is_none_or(|prefix| {
                                meta.location
                                    .prefix_match(prefix)
                                    .is_some_and(|mut remainder| remainder.next().is_some())
                            })
                        })
                    })
                    .collect::<object_store::Result<Vec<_>>>()
            });
        match result {
            Ok(objects) => stream::iter(objects.into_iter().map(Ok)).boxed(),
            Err(error) => stream::once(async move { Err(error) }).boxed(),
        }
    }

    async fn list_with_delimiter(&self, prefix: Option<&Path>) -> object_store::Result<ListResult> {
        let prefix = prefix.cloned().unwrap_or_default();
        let mut common_prefixes = BTreeSet::new();
        let mut objects = Vec::new();
        for object in self.metadata(prefix.as_ref())? {
            let location = stored_location(&object.key)?;
            let Some(mut remainder) = location.prefix_match(&prefix) else {
                continue;
            };
            let Some(child) = remainder.next() else {
                continue;
            };
            if remainder.next().is_some() {
                common_prefixes.insert(prefix.child(child));
            } else {
                objects.push(object_meta(&object)?);
            }
        }
        Ok(ListResult {
            common_prefixes: common_prefixes.into_iter().collect(),
            objects,
        })
    }

    async fn copy(&self, from: &Path, to: &Path) -> object_store::Result<()> {
        let store = self.clone();
        let from = from.to_string();
        let to = to.to_string();
        crate::asyncrt::blocking(move || store.copy_sync(&from, &to, false))
            .await
            .map_err(db_error)?
    }

    async fn copy_if_not_exists(&self, from: &Path, to: &Path) -> object_store::Result<()> {
        let store = self.clone();
        let from = from.to_string();
        let to = to.to_string();
        crate::asyncrt::blocking(move || store.copy_sync(&from, &to, true))
            .await
            .map_err(db_error)?
    }
}

#[async_trait]
impl PaginatedListStore for LocalStore {
    async fn list_paginated(
        &self,
        prefix: Option<&str>,
        options: PaginatedListOptions,
    ) -> object_store::Result<PaginatedListResult> {
        let prefix = prefix.unwrap_or_default();
        let after = options.page_token.as_deref().or(options.offset.as_deref());
        let delimiter = options.delimiter.as_deref();
        let limit = options.max_keys.unwrap_or(usize::MAX);
        let mut entries: Vec<(String, Option<Path>, Option<ObjectMeta>)> = Vec::new();
        for object in self.metadata(prefix)? {
            let Some(remainder) = object.key.strip_prefix(prefix) else {
                continue;
            };
            if after.is_some_and(|after| object.key.as_str() <= after) {
                continue;
            }
            let common = delimiter.and_then(|delimiter| {
                remainder.find(delimiter).map(|index| {
                    stored_location(&format!("{prefix}{}{}", &remainder[..index], delimiter))
                })
            });
            let common = common.transpose()?;
            if let Some(common) = common {
                if let Some((last, Some(previous), _)) = entries.last_mut() {
                    if *previous == common {
                        *last = object.key;
                        continue;
                    }
                }
                entries.push((object.key, Some(common), None));
            } else {
                entries.push((object.key.clone(), None, Some(object_meta(&object)?)));
            }
        }
        let truncated = entries.len() > limit;
        entries.truncate(limit);
        let page_token = truncated
            .then(|| entries.last().map(|(last, _, _)| last.clone()))
            .flatten();
        let mut result = ListResult {
            common_prefixes: Vec::new(),
            objects: Vec::new(),
        };
        for (_, common, object) in entries {
            if let Some(common) = common {
                result.common_prefixes.push(common);
            }
            if let Some(object) = object {
                result.objects.push(object);
            }
        }
        Ok(PaginatedListResult { result, page_token })
    }
}

#[derive(Debug)]
struct LocalUpload {
    store: LocalStore,
    location: Path,
    attributes: Attributes,
    parts: Arc<Mutex<Vec<Bytes>>>,
}

#[async_trait]
impl MultipartUpload for LocalUpload {
    fn put_part(&mut self, data: PutPayload) -> BoxFuture<'static, object_store::Result<()>> {
        self.parts.lock().unwrap().push(data.into());
        async { Ok(()) }.boxed()
    }

    async fn complete(&mut self) -> object_store::Result<PutResult> {
        let parts = std::mem::take(&mut *self.parts.lock().unwrap());
        let bytes = parts.iter().map(Bytes::len).sum();
        let mut body = Vec::with_capacity(bytes);
        for part in parts {
            body.extend_from_slice(&part);
        }
        self.store
            .put_opts(
                &self.location,
                body.into(),
                PutOptions {
                    attributes: self.attributes.clone(),
                    ..PutOptions::default()
                },
            )
            .await
    }

    async fn abort(&mut self) -> object_store::Result<()> {
        self.parts.lock().unwrap().clear();
        Ok(())
    }
}

fn object_meta(object: &StoredObject) -> object_store::Result<ObjectMeta> {
    let modified = SystemTime::UNIX_EPOCH
        .checked_add(Duration::from_millis(object.modified_ms.max(0) as u64))
        .ok_or_else(|| message_error("the object timestamp is outside the system clock range"))?;
    Ok(ObjectMeta {
        location: stored_location(&object.key)?,
        last_modified: modified.into(),
        size: object.size,
        e_tag: Some(object.etag.to_string()),
        version: None,
    })
}

fn encode_attributes(attributes: &Attributes) -> object_store::Result<String> {
    let mut stored = Vec::with_capacity(attributes.len());
    for (attribute, value) in attributes {
        let (kind, name) = match attribute {
            Attribute::ContentDisposition => ("content-disposition", None),
            Attribute::ContentEncoding => ("content-encoding", None),
            Attribute::ContentLanguage => ("content-language", None),
            Attribute::ContentType => ("content-type", None),
            Attribute::CacheControl => ("cache-control", None),
            Attribute::StorageClass => ("storage-class", None),
            Attribute::Metadata(name) => ("metadata", Some(name.as_ref().to_string())),
            _ => {
                return Err(message_error(
                    "the development store does not support this attribute",
                ))
            }
        };
        stored.push(StoredAttribute {
            kind: kind.to_string(),
            name,
            value: value.as_ref().to_string(),
        });
    }
    serde_json::to_string(&stored).map_err(db_error)
}

fn decode_attributes(encoded: &str) -> object_store::Result<Attributes> {
    let stored: Vec<StoredAttribute> = serde_json::from_str(encoded).map_err(db_error)?;
    let mut attributes = Attributes::with_capacity(stored.len());
    for stored in stored {
        let attribute = match stored.kind.as_str() {
            "content-disposition" => Attribute::ContentDisposition,
            "content-encoding" => Attribute::ContentEncoding,
            "content-language" => Attribute::ContentLanguage,
            "content-type" => Attribute::ContentType,
            "cache-control" => Attribute::CacheControl,
            "storage-class" => Attribute::StorageClass,
            "metadata" => Attribute::Metadata(stored.name.unwrap_or_default().into()),
            kind => return Err(message_error(format!("unknown stored attribute {kind:?}"))),
        };
        attributes.insert(attribute, AttributeValue::from(stored.value));
    }
    Ok(attributes)
}

#[cfg(all(test, celld_internal_tests))]
mod internal_tests {
    include!(env!("CELLD_INTERNAL_LOCAL_STORE_TESTS"));
}

/// The [`Path`] a stored key came from. Every key is stored as
/// `location.to_string()`, which is already percent-encoded, so this parses
/// that form back. `Path::from` would encode it a second time, and a listed
/// `přehled.html` would come back as `p%25C5%2599ehled.html`, a key that
/// names no object (denoland/celld#232).
fn stored_location(key: &str) -> object_store::Result<Path> {
    Ok(Path::parse(key)?)
}

fn db_error(error: impl fmt::Display) -> Error {
    message_error(error.to_string())
}

fn message_error(message: impl Into<String>) -> Error {
    Error::Generic {
        store: STORE,
        source: Box::new(std::io::Error::other(message.into())),
    }
}

fn not_found(path: &str) -> Error {
    Error::NotFound {
        path: path.to_string(),
        source: Box::new(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "the object does not exist",
        )),
    }
}

fn already_exists(path: &str) -> Error {
    Error::AlreadyExists {
        path: path.to_string(),
        source: Box::new(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "the object already exists",
        )),
    }
}

fn precondition(path: &str) -> Error {
    Error::Precondition {
        path: path.to_string(),
        source: Box::new(std::io::Error::other("the ETag does not match")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, LocalStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalStore::open(directory.path().join("objects.sqlite3")).unwrap();
        (directory, store)
    }

    fn put(store: &LocalStore, key: &str, body: &str) -> PutResult {
        store
            .put_sync(
                key.to_string(),
                Bytes::from(body.to_string()),
                PutOptions::default(),
            )
            .unwrap()
    }

    /// denoland/celld#330: with every operation opening and closing its own
    /// connection, each close was the last close, so SQLite checkpointed the
    /// WAL and deleted `-wal` and `-shm`. A store that keeps a connection
    /// leaves them in place between operations.
    #[test]
    fn only_a_real_store_is_recognized() {
        let (directory, store) = store();
        put(&store, "a", "1");
        let database = directory.path().join("objects.sqlite3");
        assert!(is_store(&database));
        drop(store);
        assert!(is_store(&database), "a closed store is still a store");

        let other = tempfile::tempdir().unwrap();
        let path = other.path().join("objects.sqlite3");
        assert!(!is_store(&path), "missing");
        std::fs::write(&path, b"").unwrap();
        assert!(!is_store(&path), "an empty (touched) file");
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0, "the check wrote to it");
        std::fs::write(&path, b"not a database at all, just some text\n").unwrap();
        assert!(!is_store(&path), "a text file");
        std::fs::remove_file(&path).unwrap();
        let foreign = Connection::open(&path).unwrap();
        foreign
            .execute_batch("CREATE TABLE objects (key TEXT); CREATE TABLE store_sequence (x);")
            .unwrap();
        drop(foreign);
        assert!(!is_store(&path), "another program's database");
        assert!(!is_store(other.path()), "a directory");
    }

    #[test]
    fn wal_files_stay_between_operations() {
        let (directory, store) = store();
        let wal = directory.path().join("objects.sqlite3-wal");
        put(&store, "a", "1");
        assert!(wal.exists(), "the WAL was deleted after a put");
        store.read("a").unwrap();
        assert!(wal.exists(), "the WAL was deleted after a read");
    }

    #[test]
    fn put_and_read_round_trip() {
        let (_directory, store) = store();
        put(&store, "a", "one");
        assert_eq!(store.read("a").unwrap().body, b"one");
        assert!(store.read("missing").is_err());
    }

    #[test]
    fn conditional_writes_keep_their_semantics() {
        let (_directory, store) = store();
        let first = put(&store, "a", "one");
        let create = PutOptions {
            mode: PutMode::Create,
            ..PutOptions::default()
        };
        assert!(store
            .put_sync("a".into(), Bytes::from("x"), create)
            .is_err());
        let stale = PutOptions {
            mode: PutMode::Update(object_store::UpdateVersion {
                e_tag: Some("999".into()),
                version: None,
            }),
            ..PutOptions::default()
        };
        assert!(store.put_sync("a".into(), Bytes::from("x"), stale).is_err());
        let current = PutOptions {
            mode: PutMode::Update(object_store::UpdateVersion {
                e_tag: first.e_tag,
                version: None,
            }),
            ..PutOptions::default()
        };
        store
            .put_sync("a".into(), Bytes::from("two"), current)
            .unwrap();
        assert_eq!(store.read("a").unwrap().body, b"two");
    }

    #[test]
    fn concurrent_puts_get_unique_etags() {
        let (_directory, store) = store();
        let threads: Vec<_> = (0..8)
            .map(|thread| {
                let store = store.clone();
                std::thread::spawn(move || {
                    (0..25)
                        .map(|index| {
                            put(&store, &format!("k{thread}-{index}"), "v")
                                .e_tag
                                .unwrap()
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut etags: Vec<String> = threads
            .into_iter()
            .flat_map(|handle| handle.join().unwrap())
            .collect();
        etags.sort();
        etags.dedup();
        assert_eq!(etags.len(), 200);
        assert_eq!(store.metadata("").unwrap().len(), 200);
    }

    #[test]
    fn two_stores_on_one_file_see_each_other() {
        let (directory, first) = store();
        let second = LocalStore::open(directory.path().join("objects.sqlite3")).unwrap();
        put(&first, "a", "from-first");
        put(&second, "b", "from-second");
        assert_eq!(second.read("a").unwrap().body, b"from-first");
        assert_eq!(first.read("b").unwrap().body, b"from-second");
    }

    fn opened(store: &LocalStore) -> usize {
        store.opened.load(Ordering::Relaxed)
    }

    #[test]
    fn operations_reuse_one_connection() {
        let (_directory, store) = store();
        let after_open = opened(&store);
        assert_eq!(after_open, 1, "open() should need one connection");
        for index in 0..50 {
            put(&store, &format!("k{index}"), "v");
            store.read(&format!("k{index}")).unwrap();
        }
        store.metadata("").unwrap();
        assert_eq!(
            opened(&store),
            after_open,
            "operations reopened the database"
        );
    }

    #[test]
    fn kept_connections_are_configured_for_durability() {
        let (_directory, store) = store();
        let (synchronous, journal, timeout): (i64, String, i64) = store
            .with_connection(|connection| {
                Ok((
                    connection.query_row("PRAGMA synchronous", [], |row| row.get(0))?,
                    connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?,
                    connection.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?,
                ))
            })
            .unwrap();
        assert_eq!(synchronous, 2, "synchronous must stay FULL");
        assert_eq!(journal, "wal");
        assert_eq!(timeout, 30_000);
        let limit: i64 = store
            .with_connection(|connection| {
                Ok(connection.query_row("PRAGMA journal_size_limit", [], |row| row.get(0))?)
            })
            .unwrap();
        assert_eq!(limit, JOURNAL_SIZE_LIMIT_BYTES);
    }

    /// Frames in the WAL since it last restarted, read with a passive
    /// checkpoint (which copies but does not restart it).
    fn wal_frames(store: &LocalStore) -> i64 {
        store
            .with_connection(|connection| {
                Ok(connection.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| row.get(1))?)
            })
            .unwrap()
    }

    fn restart_wal(store: &LocalStore) {
        store
            .with_connection(|connection| {
                connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_batch_of_deletes_is_one_transaction() {
        let (_directory, store) = store();
        for index in 0..200 {
            put(&store, &format!("ltx/0/{index:04}"), "v");
        }
        put(&store, "keep", "v");
        restart_wal(&store);
        assert_eq!(wal_frames(&store), 0);
        let locations: Vec<object_store::Result<Path>> = (0..200)
            .map(|index| Ok(Path::from(format!("ltx/0/{index:04}"))))
            .chain([Ok(Path::from("never-stored"))])
            .collect();
        let deleted: Vec<_> = host().block_on(
            store
                .delete_stream(stream::iter(locations).boxed())
                .collect::<Vec<_>>(),
        );
        assert_eq!(deleted.len(), 201);
        assert!(deleted.iter().all(Result::is_ok), "{deleted:?}");
        let keys: Vec<String> = store.metadata("").unwrap().into_iter().map(|o| o.key).collect();
        assert_eq!(keys, vec!["keep".to_string()]);
        // One commit rewrites each touched page once; a commit per key
        // appends at least one frame for each of the 200 deletes.
        let frames = wal_frames(&store);
        assert!(frames < 50, "{frames} WAL frames for one batch");
    }

    #[test]
    fn a_delete_stream_passes_input_errors_through_and_deletes_the_rest() {
        let (_directory, store) = store();
        put(&store, "a", "v");
        put(&store, "b", "v");
        let locations: Vec<object_store::Result<Path>> = vec![
            Ok(Path::from("a")),
            Err(message_error("bad input")),
            Ok(Path::from("b")),
        ];
        let deleted: Vec<_> = host().block_on(
            store
                .delete_stream(stream::iter(locations).boxed())
                .collect::<Vec<_>>(),
        );
        assert!(deleted[0].is_ok() && deleted[1].is_err() && deleted[2].is_ok());
        assert!(store.metadata("").unwrap().is_empty());
    }

    #[test]
    fn the_wal_shrinks_back_after_a_large_transaction() {
        let (directory, store) = store();
        let wal = directory.path().join("objects.sqlite3-wal");
        // One transaction larger than the limit grows the WAL past it.
        let big = vec![7u8; (JOURNAL_SIZE_LIMIT_BYTES as usize) + 16 * 1024 * 1024];
        store
            .put_sync("big".into(), Bytes::from(big), PutOptions::default())
            .unwrap();
        assert!(std::fs::metadata(&wal).unwrap().len() > JOURNAL_SIZE_LIMIT_BYTES as u64);
        // A checkpoint lets the next writer restart the WAL from its start,
        // and SQLite truncates it to the limit then.
        store
            .with_connection(|connection| {
                connection.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
                Ok(())
            })
            .unwrap();
        for index in 0..3 {
            put(&store, &format!("small{index}"), "v");
        }
        let size = std::fs::metadata(&wal).unwrap().len();
        assert!(size <= JOURNAL_SIZE_LIMIT_BYTES as u64, "WAL is {size} bytes");
        assert_eq!(store.read("big").unwrap().size as usize, (JOURNAL_SIZE_LIMIT_BYTES as usize) + 16 * 1024 * 1024);
    }

    #[test]
    fn a_failed_conditional_write_keeps_the_connection() {
        let (_directory, store) = store();
        put(&store, "a", "one");
        let before = opened(&store);
        let create = PutOptions {
            mode: PutMode::Create,
            ..PutOptions::default()
        };
        assert!(store
            .put_sync("a".into(), Bytes::from("x"), create)
            .is_err());
        put(&store, "b", "two");
        assert_eq!(opened(&store), before);
        assert_eq!(
            store.read("a").unwrap().body,
            b"one",
            "the failed write rolled back"
        );
    }

    fn fatal_failure(code: i32) -> OperationError {
        rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), None).into()
    }

    #[test]
    fn a_fatal_error_drops_the_connections_and_the_next_operation_reopens() {
        let (_directory, store) = store();
        put(&store, "a", "one");
        let before = opened(&store);
        for code in [
            rusqlite::ffi::SQLITE_IOERR,
            rusqlite::ffi::SQLITE_CORRUPT,
            rusqlite::ffi::SQLITE_NOTADB,
            rusqlite::ffi::SQLITE_READONLY,
        ] {
            let result: object_store::Result<()> =
                store.with_connection(|_| Err(fatal_failure(code)));
            assert!(result.is_err());
            assert!(
                store.idle.lock().unwrap().is_empty(),
                "code {code} kept a connection"
            );
            // The store recovers: the next operation opens a fresh connection.
            put(&store, "b", "two");
            assert_eq!(store.read("a").unwrap().body, b"one");
        }
        assert!(opened(&store) >= before + 4);
    }

    #[test]
    fn busy_and_constraint_errors_are_not_fatal() {
        let (_directory, store) = store();
        let before = opened(&store);
        for code in [rusqlite::ffi::SQLITE_BUSY, rusqlite::ffi::SQLITE_CONSTRAINT] {
            let result: object_store::Result<()> =
                store.with_connection(|_| Err(fatal_failure(code)));
            assert!(result.is_err());
        }
        put(&store, "a", "one");
        assert_eq!(opened(&store), before);
    }

    #[test]
    fn a_burst_does_not_keep_more_than_the_idle_limit() {
        let (_directory, store) = store();
        let threads: Vec<_> = (0..16)
            .map(|thread| {
                let store = store.clone();
                std::thread::spawn(move || {
                    for index in 0..10 {
                        put(&store, &format!("k{thread}-{index}"), "v");
                    }
                })
            })
            .collect();
        for handle in threads {
            handle.join().unwrap();
        }
        assert!(store.idle.lock().unwrap().len() <= MAX_IDLE_CONNECTIONS);
        assert_eq!(store.metadata("").unwrap().len(), 160);
    }

    /// The process's host runtime, which `delete_stream` hands its blocking
    /// work to (via `asyncrt::blocking`). Installed once for this test binary.
    fn host() -> &'static tokio::runtime::Runtime {
        static HOST: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
        HOST.get_or_init(|| {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            crate::asyncrt::set_host_handle(runtime.handle().clone());
            runtime
        })
    }

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn put_sized(store: &LocalStore, key: &str, len: usize) {
        store
            .put_sync(
                key.to_string(),
                Bytes::from(vec![b'x'; len]),
                PutOptions::default(),
            )
            .unwrap();
    }

    /// denoland/celld#328: a LIST read every row, and the listed columns sit
    /// behind the body's overflow pages, so each one read the whole file. A
    /// covering index answers it without the bodies.
    #[test]
    fn the_covering_listing_index_exists() {
        let (_directory, store) = store();
        let found: i64 = store
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'objects_listing'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(found, 1);
    }

    #[test]
    fn a_prefixed_list_returns_only_its_prefix_with_sizes() {
        let (_directory, store) = store();
        put_sized(&store, "a/1", 100_000);
        put_sized(&store, "a/2", 200_000);
        put_sized(&store, "ab/1", 10);
        put_sized(&store, "b/1", 300_000);
        put_sized(&store, "\u{e9}/1", 50_000);
        let listed = block_on(async {
            use futures_util::TryStreamExt as _;
            store
                .list(Some(&Path::from("a")))
                .try_collect::<Vec<_>>()
                .await
                .unwrap()
        });
        let keys: Vec<String> = listed
            .iter()
            .map(|meta| meta.location.to_string())
            .collect();
        assert_eq!(keys, ["a/1", "a/2"]);
        assert_eq!(
            listed.iter().map(|meta| meta.size).collect::<Vec<_>>(),
            [100_000, 200_000]
        );
        let everything = block_on(async {
            use futures_util::TryStreamExt as _;
            store.list(None).try_collect::<Vec<_>>().await.unwrap()
        });
        assert_eq!(everything.len(), 5);
    }

    #[test]
    fn a_paginated_list_honours_prefix_delimiter_and_offset() {
        let (_directory, store) = store();
        for key in ["p/a/1", "p/a/2", "p/b", "p/c/1", "q/x"] {
            put_sized(&store, key, 5);
        }
        let page = block_on(store.list_paginated(
            Some("p/"),
            PaginatedListOptions {
                delimiter: Some("/".into()),
                ..PaginatedListOptions::default()
            },
        ))
        .unwrap();
        let prefixes: Vec<String> = page
            .result
            .common_prefixes
            .iter()
            .map(|p| p.to_string())
            .collect();
        let objects: Vec<String> = page
            .result
            .objects
            .iter()
            .map(|o| o.location.to_string())
            .collect();
        assert_eq!(prefixes, ["p/a", "p/c"]);
        assert_eq!(objects, ["p/b"]);
    }

    #[test]
    fn prefix_upper_bounds_byte_prefixes() {
        assert_eq!(prefix_upper("a/b"), Some(b"a/c".to_vec()));
        assert_eq!(prefix_upper("a\x7f"), Some(b"a\x80".to_vec()));
        assert_eq!(prefix_upper("\u{e9}"), Some(vec![0xC3, 0xAA]));
        assert_eq!(prefix_upper(""), None);
    }

    #[test]
    fn metadata_reads_no_bodies_and_bounds_multibyte_prefixes() {
        let (_directory, store) = store();
        put_sized(&store, "a/1", 100_000);
        put_sized(&store, "\u{e9}/1", 50_000);
        let listed = store.metadata("a/").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].size, 100_000);
        assert!(listed[0].body.is_empty(), "a listing reads no bodies");
        assert_eq!(store.metadata("\u{e9}/").unwrap().len(), 1);
        assert!(store.metadata("\u{e8}/").unwrap().is_empty());
        assert_eq!(store.metadata("").unwrap().len(), 2);
    }

    /// The listing rides the covering index under a prefix bound, not a full
    /// scan. EXPLAIN the exact statement `metadata()` prepares.
    #[test]
    fn listing_plan_uses_the_covering_index() {
        let (_directory, store) = store();
        put_sized(&store, "a/1", 1000);
        fn plan_of<P: rusqlite::Params>(store: &LocalStore, bounded: bool, args: P) -> Vec<String> {
            let sql = format!("EXPLAIN QUERY PLAN {}", listing_sql(bounded));
            store
                .with_connection(|connection| {
                    let mut statement = connection.prepare(&sql)?;
                    let rows = statement.query_map(args, |row| row.get::<_, String>(3))?;
                    Ok(rows.collect::<Result<Vec<_>, _>>()?)
                })
                .unwrap()
        }
        let plan = plan_of(&store, true, params!["a/", b"a0".as_slice()]);
        assert!(
            plan.iter()
                .any(|step| step.contains("SEARCH") && step.contains("objects_listing")),
            "the listing must seek the covering index: {plan:?}"
        );
        assert!(
            plan.iter().any(|step| step.contains("key<?")),
            "the listing must bound the scan above by the prefix: {plan:?}"
        );
        let plan = plan_of(&store, false, params![""]);
        assert!(
            plan.iter().any(|step| step.contains("objects_listing")),
            "the empty-prefix listing must use the covering index: {plan:?}"
        );
    }
}
