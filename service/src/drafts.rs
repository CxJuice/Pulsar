// Keep disk writes and recovery in one place. A failed read must never turn a
// non-empty profile into a writable, empty draft collection.
use super::{ApiError, DraftMap, StatusCode, Value, stage};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

type Changes = Vec<(String, Option<Value>)>;

pub(super) struct DraftStore {
    pub(super) path: PathBuf,
    entries: Arc<Mutex<DraftMap>>,
    pub(super) recovery: Option<&'static str>,
    error: Option<&'static str>,
}

impl DraftStore {
    pub(super) fn open(path: PathBuf) -> Self {
        let (entries, recovery, error) = match load(&path) {
            Ok((data, message)) => (data, message, None),
            Err(reason) => (DraftMap::new(), None, Some(reason)),
        };
        Self {
            path,
            entries: Arc::new(Mutex::new(entries)),
            recovery,
            error,
        }
    }

    pub(super) async fn lock(&self) -> Result<OwnedMutexGuard<DraftMap>, ApiError> {
        if let Some(error) = self.error {
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, error));
        }
        Ok(self.entries.clone().lock_owned().await)
    }

    pub(super) async fn commit(
        &self,
        mut entries: OwnedMutexGuard<DraftMap>,
        mut changes: Changes,
    ) -> Result<(), ApiError> {
        changes.retain(|(key, next)| entries.get(key) != next.as_ref());
        if changes.is_empty() {
            return Ok(());
        }
        let path = self.path.clone();
        // Move the lock into the blocking task. Dropping the HTTP request must
        // not expose an intermediate map or start a second writer on the same file.
        tokio::task::spawn_blocking(move || {
            apply(&mut entries, &mut changes);
            if let Err(message) = persist(&path, &entries) {
                changes.reverse();
                apply(&mut entries, &mut changes);
                return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, message));
            }
            Ok(())
        })
        .await
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "本地草稿写入任务异常"))?
    }
}

// Swap only the modified entries. After this call, changes is the undo log.
fn apply(entries: &mut DraftMap, changes: &mut Changes) {
    for (key, value) in changes {
        *value = match value.take() {
            Some(next) => entries.insert(key.clone(), next),
            None => entries.remove(key),
        };
    }
}

enum Snapshot {
    Missing,
    Damaged,
    Valid(DraftMap),
}

fn read(path: &Path) -> Result<Snapshot, &'static str> {
    let bytes = match fs::read(path) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Snapshot::Missing),
        Err(_) => return Err("无法读取本地草稿，已暂停写入。请检查应用数据目录的读取权限后重启。"),
    };
    match serde_json::from_slice::<DraftMap>(&bytes) {
        Ok(data)
            if data
                .values()
                .all(|draft| draft["translation"].is_string() && stage(draft).is_ok()) =>
        {
            Ok(Snapshot::Valid(data))
        }
        _ => Ok(Snapshot::Damaged),
    }
}

fn load(path: &Path) -> Result<(DraftMap, Option<&'static str>), &'static str> {
    let damaged = match read(path)? {
        Snapshot::Valid(data) => return Ok((data, None)),
        Snapshot::Missing => false,
        Snapshot::Damaged => true,
    };
    // An interrupted rotation leaves a fully written .tmp next to the previous
    // .bak, with no primary. For a damaged primary prefer the known backup.
    let pending = ("tmp", "已从中断的保存中恢复本地草稿，请核对最近的编辑。");
    let backup = ("bak", "已从备份恢复本地草稿，请核对最近的编辑。");
    let candidates = if damaged {
        [backup, pending]
    } else {
        [pending, backup]
    };
    let mut found_damage = damaged;
    for (extension, message) in candidates {
        match read(&path.with_extension(extension))? {
            Snapshot::Missing => continue,
            Snapshot::Damaged => found_damage = true,
            Snapshot::Valid(data) => {
                if damaged {
                    preserve_damaged(path).map_err(|_| "无法保留已损坏的 drafts.json，已暂停写入。请先备份应用数据目录并检查写入权限。")?;
                }
                // Keep the recovery source intact, including the only valid
                // backup, until the restored primary is safely installed.
                let staging = path.with_extension("restore");
                write_snapshot(&staging, &data)
                    .and_then(|_| fs::rename(&staging, path))
                    .map_err(
                        |_| "无法恢复本地草稿，已保留备份。请检查磁盘空间和写入权限后重启。",
                    )?;
                return Ok((data, Some(message)));
            }
        }
    }
    if found_damage {
        Err(
            "本地草稿损坏且没有可用备份，已暂停写入。请先备份应用数据目录中的 drafts 文件，再恢复 drafts.json 并重启。",
        )
    } else {
        Ok((DraftMap::new(), None))
    }
}

fn preserve_damaged(path: &Path) -> io::Result<()> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut original = File::open(path)?;
    let mut copy = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path.with_extension(format!("corrupt-{stamp}")))?;
    io::copy(&mut original, &mut copy)?;
    copy.sync_all()
}

fn write_snapshot(path: &Path, entries: &DraftMap) -> io::Result<()> {
    let bytes = serde_json::to_vec(entries)?;
    let mut file = File::create(path)?;
    file.write_all(&bytes)?;
    file.sync_all()
}

fn persist(path: &Path, entries: &DraftMap) -> Result<(), &'static str> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建草稿目录")?;
    }
    let temp = path.with_extension("tmp");
    write_snapshot(&temp, entries).map_err(|_| "无法写入本地草稿，请检查磁盘空间和写入权限")?;
    let backup = path.with_extension("bak");
    let had_primary = path.try_exists().map_err(|_| "无法读取本地草稿")?;
    if had_primary {
        fs::rename(path, &backup).map_err(|_| "无法备份本地草稿")?;
    }
    if fs::rename(&temp, path).is_err() {
        if had_primary {
            let _ = fs::rename(&backup, path);
        }
        return Err("保存本地草稿失败");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Profile(PathBuf);
    impl Profile {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let directory = std::env::temp_dir().join(format!(
                "pulsar-drafts-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir(&directory).unwrap();
            Self(directory.join("drafts.json"))
        }
        fn open(&self) -> DraftStore {
            DraftStore::open(self.0.clone())
        }
        fn write(&self, extension: &str, text: &str) {
            let entries = DraftMap::from([("1/5/9".to_owned(), draft(text))]);
            write_snapshot(&self.0.with_extension(extension), &entries).unwrap();
        }
    }
    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.parent().unwrap());
        }
    }
    fn draft(text: &str) -> Value {
        json!({"translation":text,"stage":1,"updatedAt":"v1"})
    }

    #[tokio::test]
    async fn normal_start_prefers_the_committed_version_even_if_empty() {
        let profile = Profile::new();
        let store = profile.open();
        assert!(store.lock().await.unwrap().is_empty());
        assert!(!profile.0.exists());
        profile.write("tmp", "uncommitted");
        profile.write("bak", "old");
        fs::write(&profile.0, b"{}").unwrap();
        let store = profile.open();
        assert!(store.lock().await.unwrap().is_empty());
        assert!(store.recovery.is_none());
    }

    #[tokio::test]
    async fn interrupted_rotation_recovers_complete_temp_or_falls_back_to_backup() {
        for complete in [true, false] {
            let profile = Profile::new();
            profile.write("bak", "previous");
            if complete {
                profile.write("tmp", "new");
            } else {
                fs::write(profile.0.with_extension("tmp"), b"{").unwrap();
            }
            let store = profile.open();
            assert!(store.recovery.is_some());
            let expected = if complete { "new" } else { "previous" };
            assert_eq!(store.lock().await.unwrap()["1/5/9"], draft(expected));
            let restarted = profile.open();
            assert!(restarted.recovery.is_none());
            assert_eq!(restarted.lock().await.unwrap()["1/5/9"], draft(expected));
        }
    }

    #[tokio::test]
    async fn damaged_primary_is_preserved_and_never_rotated_over_a_good_backup() {
        let profile = Profile::new();
        profile.write("bak", "recover me");
        let damaged = br#"{"1/5/9":{"translation":null,"stage":1}}"#;
        fs::write(&profile.0, damaged).unwrap();
        let store = profile.open();
        assert_eq!(store.lock().await.unwrap()["1/5/9"], draft("recover me"));
        let entries = store.lock().await.unwrap();
        store
            .commit(entries, vec![("1/5/9".into(), Some(draft("later")))])
            .await
            .unwrap();
        let backup: DraftMap =
            serde_json::from_slice(&fs::read(profile.0.with_extension("bak")).unwrap()).unwrap();
        assert_eq!(backup["1/5/9"], draft("recover me"));
        let archived = fs::read_dir(profile.0.parent().unwrap())
            .unwrap()
            .flatten()
            .find(|file| {
                file.file_name()
                    .to_string_lossy()
                    .starts_with("drafts.corrupt-")
            })
            .unwrap();
        assert_eq!(fs::read(archived.path()).unwrap(), damaged);
        assert_eq!(
            profile.open().lock().await.unwrap()["1/5/9"],
            draft("later")
        );
    }

    #[tokio::test]
    async fn unreadable_or_damaged_profiles_never_offer_an_empty_writable_map() {
        let profile = Profile::new();
        fs::write(&profile.0, b"{").unwrap();
        fs::write(profile.0.with_extension("bak"), b"[null]").unwrap();
        let store = profile.open();
        let err = store.lock().await.unwrap_err();
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(err.message.contains("暂停写入"));
        assert_eq!(fs::read(&profile.0).unwrap(), b"{");
        assert_eq!(
            fs::read(profile.0.with_extension("bak")).unwrap(),
            b"[null]"
        );

        let unreadable = Profile::new();
        fs::create_dir(&unreadable.0).unwrap();
        unreadable.write("bak", "valid");
        assert!(unreadable.open().lock().await.is_err());
        assert!(unreadable.0.is_dir());
    }

    #[tokio::test]
    async fn write_errors_roll_back_every_change_and_identical_writes_skip_disk() {
        let profile = Profile::new();
        profile.write("json", "old");
        let before = fs::read(&profile.0).unwrap();
        let store = profile.open();
        fs::create_dir(profile.0.with_extension("tmp")).unwrap();
        let entries = store.lock().await.unwrap();
        store
            .commit(
                entries,
                vec![("1/5/9".into(), Some(draft("old"))), ("1/5/8".into(), None)],
            )
            .await
            .unwrap();
        let entries = store.lock().await.unwrap();
        assert!(
            store
                .commit(
                    entries,
                    vec![("1/5/9".into(), None), ("1/5/8".into(), Some(draft("new"))),]
                )
                .await
                .is_err()
        );
        let entries = store.lock().await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries["1/5/9"], draft("old"));
        assert_eq!(fs::read(&profile.0).unwrap(), before);
    }
}
