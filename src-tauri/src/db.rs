//! SQLite access for the webview, exposed as Tauri commands.
//!
//! A single `rusqlite::Connection` lives behind a mutex in managed state and
//! every command serialises through it. The frontend `Executor` maps 1:1 onto
//! `db_query` / `db_execute` / `db_batch`; `db_backup` / `db_restore` back the
//! zip backup feature; `db_path` is informational.
//!
//! The commands are thin wrappers over `Db` methods so the SQL plumbing can be
//! unit-tested without a Tauri runtime (`cargo test`).

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use rusqlite::{
    Connection, params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use tauri::{Manager, State};

pub const DB_FILE_NAME: &str = "finance.sqlite";

/// Managed state: the live connection (None only while a restore swaps files)
/// and the path of the database file.
pub struct Db {
    pub conn: Mutex<Option<Connection>>,
    pub path: PathBuf,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

#[derive(Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Option<Vec<Json>>,
}

impl Db {
    /// Open (creating if needed) the database at `path`, creating its parent directory.
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let conn = open_connection(&path)?;
        Ok(Self {
            conn: Mutex::new(Some(conn)),
            path,
        })
    }

    /// Run a statement that returns rows. Rows come back as arrays in column order.
    pub fn query(&self, sql: &str, params: &[Json]) -> Result<Vec<Vec<Json>>, String> {
        let guard = self.lock()?;
        query_rows(live(&guard)?, sql, params)
    }

    /// Run a single statement and report affected rows + last inserted rowid.
    pub fn execute(&self, sql: &str, params: &[Json]) -> Result<ExecResult, String> {
        let guard = self.lock()?;
        run_statement(live(&guard)?, sql, params)
    }

    /// Run every statement inside one transaction; any failure rolls all of them back.
    pub fn batch(&self, statements: &[BatchStatement]) -> Result<(), String> {
        let mut guard = self.lock()?;
        let conn = guard.as_mut().ok_or_else(not_open)?;
        let tx = conn.transaction().map_err(sql_err)?;
        for (index, statement) in statements.iter().enumerate() {
            run_statement(
                &tx,
                &statement.sql,
                statement.params.as_deref().unwrap_or(&[]),
            )
            .map_err(|e| format!("batch statement {} failed: {e}", index + 1))?;
        }
        // Dropping `tx` without commit (on any `?` above) rolls back.
        tx.commit().map_err(sql_err)
    }

    /// Write a consistent snapshot of the database to `dest` (replacing it if present).
    pub fn backup(&self, dest: &Path) -> Result<(), String> {
        if dest.exists() {
            fs::remove_file(dest).map_err(|e| format!("cannot replace {}: {e}", dest.display()))?;
        }
        if let Some(parent) = dest.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let guard = self.lock()?;
        let conn = live(&guard)?;
        conn.execute("VACUUM INTO ?1", [dest.to_string_lossy().as_ref()])
            .map_err(|e| format!("backup to {} failed: {e}", dest.display()))?;
        Ok(())
    }

    /// Replace the live database with the SQLite file at `src`.
    ///
    /// Closes the connection, removes `finance.sqlite` (+ `-wal`, `-shm`), copies
    /// `src` into place and reopens. Whatever happens, the connection is reopened
    /// on the file that ends up on disk so the app keeps working.
    pub fn restore(&self, src: &Path) -> Result<(), String> {
        validate_sqlite_file(src)?;

        let mut guard = self.lock()?;
        if let Some(conn) = guard.take()
            && let Err((conn, e)) = conn.close()
        {
            *guard = Some(conn);
            return Err(format!("cannot close database: {e}"));
        }

        let replaced = replace_database_files(&self.path, src);
        let reopened = open_connection(&self.path);
        match (replaced, reopened) {
            (Ok(()), Ok(conn)) => {
                *guard = Some(conn);
                Ok(())
            }
            (Err(e), Ok(conn)) => {
                *guard = Some(conn);
                Err(e)
            }
            (Ok(()), Err(e)) => Err(format!(
                "restored file copied but the database could not be reopened: {e}"
            )),
            (Err(e1), Err(e2)) => Err(format!(
                "{e1}; additionally the database could not be reopened: {e2}"
            )),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Option<Connection>>, String> {
        self.conn
            .lock()
            .map_err(|_| "database lock poisoned".to_string())
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (invoked from src/platform/tauriExecutor.ts and backup.ts)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn db_query(
    db: State<'_, Db>,
    sql: String,
    params: Option<Vec<Json>>,
) -> Result<Vec<Vec<Json>>, String> {
    db.query(&sql, params.as_deref().unwrap_or(&[]))
}

#[tauri::command]
pub async fn db_execute(
    db: State<'_, Db>,
    sql: String,
    params: Option<Vec<Json>>,
) -> Result<ExecResult, String> {
    db.execute(&sql, params.as_deref().unwrap_or(&[]))
}

#[tauri::command]
pub async fn db_batch(db: State<'_, Db>, statements: Vec<BatchStatement>) -> Result<(), String> {
    db.batch(&statements)
}

/// Backup and restore only ever move files through `<app data>/backups` (the JS side zips
/// from there and stages restores there). Confining the commands to that directory means a
/// compromised webview cannot vacuum the database to an arbitrary path or copy an arbitrary
/// SQLite file over the live one.
fn confined_to_backups(app: &tauri::AppHandle, requested: &str) -> Result<PathBuf, String> {
    let backups = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?
        .join("backups");
    fs::create_dir_all(&backups).map_err(|e| format!("cannot create {}: {e}", backups.display()))?;
    let backups = backups
        .canonicalize()
        .map_err(|e| format!("cannot resolve {}: {e}", backups.display()))?;
    let path = Path::new(requested);
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("{requested} has no file name"))?;
    // The file itself may not exist yet (backup target); its parent must, and must be the backups dir.
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("{requested} is not inside the backups directory"))?
        .canonicalize()
        .map_err(|e| format!("cannot resolve {}: {e}", path.display()))?;
    if parent != backups {
        return Err(format!("{requested} is not inside the backups directory"));
    }
    Ok(backups.join(file_name))
}

#[tauri::command]
pub async fn db_backup(app: tauri::AppHandle, db: State<'_, Db>, dest: String) -> Result<(), String> {
    let dest = confined_to_backups(&app, &dest)?;
    db.backup(&dest)
}

#[tauri::command]
pub async fn db_restore(app: tauri::AppHandle, db: State<'_, Db>, src: String) -> Result<(), String> {
    let src = confined_to_backups(&app, &src)?;
    db.restore(&src)
}

/// Absolute path of the database file.
#[tauri::command]
pub fn db_path(db: State<'_, Db>) -> Result<String, String> {
    Ok(db.path.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

fn open_connection(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent()
        && !dir.as_os_str().is_empty()
    {
        fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let conn = Connection::open(path)
        .map_err(|e| format!("cannot open database {}: {e}", path.display()))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(sql_err)?;
    // `PRAGMA journal_mode` returns the resulting mode as a row, so read it back.
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .map_err(sql_err)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(format!("could not enable WAL (journal_mode={mode})"));
    }
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(sql_err)?;
    Ok(conn)
}

fn live(guard: &Option<Connection>) -> Result<&Connection, String> {
    guard.as_ref().ok_or_else(not_open)
}

fn not_open() -> String {
    "database is not open".to_string()
}

fn sql_err(e: rusqlite::Error) -> String {
    e.to_string()
}

fn query_rows(conn: &Connection, sql: &str, params: &[Json]) -> Result<Vec<Vec<Json>>, String> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let column_count = stmt.column_count();
    let mut rows = stmt
        .query(params_from_iter(params.iter().map(to_sql)))
        .map_err(sql_err)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(sql_err)? {
        let mut values = Vec::with_capacity(column_count);
        for index in 0..column_count {
            values.push(from_sql(row.get_ref(index).map_err(sql_err)?));
        }
        out.push(values);
    }
    Ok(out)
}

fn run_statement(conn: &Connection, sql: &str, params: &[Json]) -> Result<ExecResult, String> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let bound = params_from_iter(params.iter().map(to_sql));
    if stmt.column_count() > 0 {
        // Statements that yield rows (RETURNING, some PRAGMAs) must be stepped
        // to completion; `execute` would refuse them.
        let mut rows = stmt.query(bound).map_err(sql_err)?;
        while rows.next().map_err(sql_err)?.is_some() {}
    } else {
        stmt.execute(bound).map_err(sql_err)?;
    }
    Ok(ExecResult {
        changes: conn.changes(),
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

/// JSON (from `invoke`) -> SQLite parameter.
fn to_sql(value: &Json) -> SqlValue {
    match value {
        Json::Null => SqlValue::Null,
        Json::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Json::Number(n) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => SqlValue::Real(n.as_f64().unwrap_or(f64::NAN)),
        },
        Json::String(s) => SqlValue::Text(s.clone()),
        Json::Array(_) | Json::Object(_) => SqlValue::Text(value.to_string()),
    }
}

/// SQLite cell -> JSON (back to `invoke`).
fn from_sql(value: ValueRef<'_>) -> Json {
    match value {
        ValueRef::Null => Json::Null,
        ValueRef::Integer(i) => Json::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Json::Number)
            .unwrap_or(Json::Null),
        ValueRef::Text(t) => Json::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Json::Array(b.iter().map(|byte| Json::from(*byte)).collect()),
    }
}

fn replace_database_files(path: &Path, src: &Path) -> Result<(), String> {
    // Copy next to the live file first so a failed copy (disk full, source gone) leaves the
    // current database untouched; the rename is atomic on the same volume.
    let staged = with_suffix(path, ".restore-tmp");
    fs::copy(src, &staged).map_err(|e| {
        format!(
            "cannot copy {} to {}: {e}",
            src.display(),
            staged.display()
        )
    })?;
    fs::rename(&staged, path).map_err(|e| {
        let _ = fs::remove_file(&staged);
        format!("cannot replace {}: {e}", path.display())
    })?;
    // Stale journal files would be replayed against the restored file; drop them after the swap.
    for suffix in ["-wal", "-shm"] {
        let file = with_suffix(path, suffix);
        if file.exists() {
            fs::remove_file(&file).map_err(|e| format!("cannot remove {}: {e}", file.display()))?;
        }
    }
    Ok(())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(suffix);
    PathBuf::from(os)
}

/// Cheap sanity check so a restore never swaps in a non-SQLite file.
fn validate_sqlite_file(path: &Path) -> Result<(), String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    let mut header = [0u8; 16];
    file.read_exact(&mut header)
        .map_err(|_| format!("{} is not a SQLite database (too short)", path.display()))?;
    if &header != b"SQLite format 3\0" {
        return Err(format!("{} is not a SQLite database", path.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Per-test scratch directory under the OS temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "kantha-db-test-{tag}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fresh(tag: &str) -> (TempDir, Db) {
        let tmp = TempDir::new(tag);
        // Nested path: `open` must create the missing parent directory.
        let db = Db::open(tmp.path("nested/finance.sqlite")).expect("open");
        (tmp, db)
    }

    fn stmt(sql: &str, params: Option<Vec<Json>>) -> BatchStatement {
        BatchStatement {
            sql: sql.to_string(),
            params,
        }
    }

    fn count(db: &Db) -> Json {
        db.query("SELECT count(*) FROM t", &[]).expect("count")[0][0].clone()
    }

    #[test]
    fn opens_with_wal_and_foreign_keys() {
        let (_tmp, db) = fresh("pragmas");
        assert_eq!(
            db.query("PRAGMA journal_mode", &[]).unwrap(),
            vec![vec![json!("wal")]]
        );
        assert_eq!(
            db.query("PRAGMA foreign_keys", &[]).unwrap(),
            vec![vec![json!(1)]]
        );
    }

    #[test]
    fn maps_values_both_ways() {
        let (_tmp, db) = fresh("values");
        db.execute(
            "CREATE TABLE t (i INTEGER, r REAL, s TEXT, b BLOB, n TEXT, j TEXT, flag INTEGER)",
            &[],
        )
        .unwrap();
        let result = db
            .execute(
                "INSERT INTO t VALUES (?1, ?2, ?3, X'0102', ?4, ?5, ?6)",
                &[
                    json!(42),
                    json!(1.5),
                    json!("hi"),
                    Json::Null,
                    json!({ "a": [1, 2] }),
                    json!(true),
                ],
            )
            .unwrap();
        assert_eq!(
            result,
            ExecResult {
                changes: 1,
                last_insert_rowid: 1
            }
        );
        assert_eq!(
            db.query("SELECT i, r, s, b, n, j, flag FROM t", &[]).unwrap(),
            vec![vec![
                json!(42),
                json!(1.5),
                json!("hi"),
                json!([1, 2]),
                Json::Null,
                json!(r#"{"a":[1,2]}"#),
                json!(1),
            ]]
        );
    }

    #[test]
    fn execute_handles_statements_that_return_rows() {
        let (_tmp, db) = fresh("returning");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", &[])
            .unwrap();
        let result = db
            .execute("INSERT INTO t (v) VALUES (?1) RETURNING id", &[json!("x")])
            .unwrap();
        assert_eq!(result.changes, 1);
        assert_eq!(result.last_insert_rowid, 1);
        assert_eq!(count(&db), json!(1));
    }

    #[test]
    fn batch_is_atomic() {
        let (_tmp, db) = fresh("batch");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)", &[])
            .unwrap();

        let err = db
            .batch(&[
                stmt("INSERT INTO t (v) VALUES (?1)", Some(vec![json!("ok")])),
                stmt("INSERT INTO t (v) VALUES (NULL)", None),
            ])
            .unwrap_err();
        assert!(err.contains("batch statement 2"), "{err}");
        assert_eq!(count(&db), json!(0), "failed batch must roll back");

        db.batch(&[
            stmt("INSERT INTO t (v) VALUES ('a')", None),
            stmt("INSERT INTO t (v) VALUES (?1)", Some(vec![json!("b")])),
        ])
        .unwrap();
        assert_eq!(count(&db), json!(2));
    }

    #[test]
    fn backup_and_restore_round_trip() {
        let (tmp, db) = fresh("backup");
        db.execute("CREATE TABLE t (v TEXT)", &[]).unwrap();
        db.execute("INSERT INTO t VALUES ('before')", &[]).unwrap();

        let snapshot = tmp.path("snapshots/snap.sqlite");
        db.backup(&snapshot).unwrap();
        db.backup(&snapshot).unwrap(); // must replace an existing file
        assert!(snapshot.is_file());

        db.execute("UPDATE t SET v = 'after'", &[]).unwrap();
        assert_eq!(
            db.query("SELECT v FROM t", &[]).unwrap(),
            vec![vec![json!("after")]]
        );

        db.restore(&snapshot).unwrap();
        assert_eq!(
            db.query("SELECT v FROM t", &[]).unwrap(),
            vec![vec![json!("before")]]
        );
        assert_eq!(
            db.query("PRAGMA journal_mode", &[]).unwrap(),
            vec![vec![json!("wal")]],
            "reopened connection is back in WAL mode"
        );
    }

    #[test]
    fn restore_rejects_non_sqlite_and_keeps_db_usable() {
        let (tmp, db) = fresh("bad-restore");
        db.execute("CREATE TABLE t (v TEXT)", &[]).unwrap();
        let bogus = tmp.path("bogus.sqlite");
        fs::write(&bogus, b"definitely not a database").unwrap();

        let err = db.restore(&bogus).unwrap_err();
        assert!(err.contains("not a SQLite database"), "{err}");
        assert_eq!(count(&db), json!(0), "connection still works");
    }
}
