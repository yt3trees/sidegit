//! 画面に渡す状態と実際の作業ツリー・インデックスを照合する。
//! 各テストは専用のローカルリポジトリだけを使い、外部リモートには接続しない。
use crate::{ext_branches, ext_ctxmenu, ext_history, ext_logview, ext_search, ext_stash, git};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::async_runtime::block_on;

struct Repo(PathBuf);

impl Repo {
    fn new() -> Self {
        // Git フックなどから呼ばれても、親プロセスのリポジトリを操作しない。
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
        ] {
            assert!(std::env::var_os(key).is_none(), "{key} が設定されています");
        }
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "sidegit-workflow-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        // 既存のフォルダを再利用・削除せず、このテストが作成できた場合だけ所有する。
        fs::create_dir(&path).unwrap();
        let repo = Self(path);
        repo.git(&["init", "-q", "-b", "main", "--template="]);
        for (name, value) in [
            ("user.name", "SideGit Test"),
            ("user.email", "test@example.invalid"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
            ("core.hooksPath", ".git/empty-hooks"),
            ("core.excludesFile", ".git/empty-ignore"),
            ("diff.renames", "true"),
        ] {
            repo.git(&["config", "--local", name, value]);
        }
        repo
    }

    fn seeded() -> Self {
        let repo = Self::new();
        repo.commit("note.txt", "original\n", "最初のコミット");
        repo
    }

    fn path(&self) -> &str {
        self.0.to_str().unwrap()
    }

    fn git(&self, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(&self.0)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .trim_end()
            .to_string()
    }

    fn write(&self, path: &str, body: &str) {
        fs::write(self.0.join(path), body).unwrap();
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.0.join(path)).unwrap()
    }

    fn commit(&self, path: &str, body: &str, message: &str) {
        self.write(path, body);
        self.git(&["add", "--", path]);
        self.git(&["commit", "-qm", message]);
    }

    fn status(&self) -> git::RepoStatus {
        block_on(git::get_repo_status(self.path())).unwrap()
    }

    fn stashes(&self) -> Vec<ext_stash::StashEntry> {
        block_on(ext_stash::stash_list(self.path().into())).unwrap()
    }
}

#[test]
fn ai_reads_only_staged_content() {
    let repo = Repo::new();
    let diff = || block_on(crate::ext_ai::staged_diff(repo.path()));
    assert!(diff().is_err());
    repo.write("test.txt", "staged\n");
    repo.git(&["add", "test.txt"]);
    repo.write("test.txt", "private\n");
    let text = diff().unwrap().text;
    assert!(text.contains("+staged") && !text.contains("private"));
    repo.write("test.txt", &"x".repeat(70000));
    repo.git(&["add", "test.txt"]);
    let large = diff().unwrap();
    assert!(large.summary.is_some());
    assert!(large.text.len() <= 65536 && large.text.contains("[truncated]"));
}

#[test]
fn ai_samples_across_directories_and_tracks_omitted_files() {
    let repo = Repo::new();
    for dir in ["src", "ui"] {
        fs::create_dir(repo.0.join(dir)).unwrap();
    }
    for i in 0..400 {
        repo.write(&format!("src/{i:03}-{}.rs", "a".repeat(60)), "code\n");
    }
    repo.write("src/z.rs", "first\nsecond\n");
    repo.write("ui/日本語[1].js", "visible\n");
    repo.write("package-lock.json", &"ignored\n".repeat(10000));
    repo.git(&["add", "."]);
    repo.write("ui/日本語[1].js", "private\n");
    let diff = || block_on(crate::ext_ai::staged_diff(repo.path())).unwrap();
    let before = diff();
    assert!(before.summary.as_ref().unwrap().notice().contains("ディレクトリ集計・全403件中12件"));
    assert!(before.text.len() <= 65536);
    assert!(before.text.contains("+visible") && before.text.contains("+second"));
    assert!(!before.text.contains("ignored") && !before.text.contains("private"));
    repo.write("package-lock.json", &"changed\n".repeat(10000));
    repo.git(&["add", "package-lock.json"]);
    let after = diff();
    assert_eq!(before.text, after.text);
    assert_ne!(before.fingerprint, after.fingerprint);
    assert_ne!(before.preview_id(), after.preview_id());
    let options = serde_json::from_value(serde_json::json!({
        "previewId": before.preview_id(), "model": "default", "language": "日本語",
        "history": false, "instructions": "", "prefix": ""
    })).unwrap();
    let result = block_on(crate::ext_ai::generate_commit_message(repo.path().into(), options));
    assert!(matches!(result, Err(e) if e.contains("送信しませんでした")));
}

#[test]
fn ai_split_works_on_initial_commit_without_head() {
    let repo = Repo::new();
    repo.write("a.txt", "first\n");
    repo.write("b.txt", "second\n");
    repo.git(&["add", "a.txt", "b.txt"]);
    let diff = block_on(crate::ext_ai::staged_diff(repo.path())).unwrap();
    let snap = block_on(crate::ext_ai::apply_split(
        repo.path().into(),
        diff.preview_id(),
        "main".into(),
        vec![vec!["a.txt".into()]],
    ))
    .unwrap();
    assert_eq!(repo.git(&["diff", "--cached", "--name-only"]), "a.txt");
    assert_eq!(repo.read("b.txt"), "second\n");

    block_on(git::commit_changes(repo.path(), "feat: add a", false)).unwrap();
    block_on(crate::ext_ai::continue_split(
        repo.path().into(),
        "main".into(),
        snap,
        vec![vec!["b.txt".into()]],
    ))
    .unwrap();
    assert_eq!(repo.git(&["diff", "--cached", "--name-only"]), "b.txt");
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn empty_repository_has_no_commits_but_accepts_the_first_stage() {
    let r = Repo::new();
    assert!(block_on(git::get_commit_log(r.path(), 10))
        .unwrap()
        .is_empty());
    r.write("初回.txt", "まだ履歴がない");
    block_on(git::stage_file(r.path(), "初回.txt")).unwrap();
    assert_eq!(r.status().changes[0].index_status, "A");
    block_on(git::unstage_file(r.path(), "初回.txt")).unwrap();
    assert_eq!(r.status().changes[0].work_status, "U");
    assert_eq!(r.read("初回.txt"), "まだ履歴がない");
}

#[test]
fn unstage_all_before_first_commit_preserves_files() {
    let r = Repo::new();
    r.write("a.txt", "a");
    r.write("b.txt", "b");
    block_on(git::stage_all(r.path())).unwrap();
    assert_eq!(r.git(&["ls-files"]), "a.txt\nb.txt");
    block_on(git::unstage_all(r.path())).unwrap();
    assert_eq!(r.git(&["ls-files"]), "");
    assert_eq!(r.status().changes.len(), 2);
}

#[test]
fn partially_staged_file_shows_two_independent_diffs() {
    let r = Repo::seeded();
    r.write("note.txt", "index\n");
    block_on(git::stage_file(r.path(), "note.txt")).unwrap();
    r.write("note.txt", "work\n");
    let status = r.status();
    let file = &status.changes[0];
    assert!(file.staged && file.unstaged);
    for (staged, expected) in [(true, ["original", "index"]), (false, ["index", "work"])] {
        let diff = block_on(git::get_working_diff(r.path(), "note.txt", staged, false, false)).unwrap();
        let lines: Vec<_> = diff.hunks[0]
            .lines
            .iter()
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(lines, expected);
    }
}

#[test]
fn discard_only_reverts_the_unstaged_part() {
    let r = Repo::seeded();
    r.write("note.txt", "keep\n");
    block_on(git::stage_all(r.path())).unwrap();
    r.write("note.txt", "discard\n");
    block_on(git::discard_file(r.path(), "note.txt", false)).unwrap();
    assert_eq!(r.read("note.txt"), "keep\n");
    assert_eq!(r.git(&["show", ":note.txt"]), "keep");
    assert!(!r.status().changes[0].unstaged);
}

#[test]
fn untracked_leading_space_does_not_select_the_other_file() {
    let r = Repo::new();
    // trim すると両方が同じパスになり、別ファイルをステージ・破棄してしまう。
    r.write(" draft.txt", "先頭空白あり");
    r.write("draft.txt", "先頭空白なし");
    let files = r.status().changes;
    assert_eq!(files.len(), 2);
    let spaced = files.iter().find(|f| f.path == " draft.txt").unwrap();
    block_on(git::stage_file(r.path(), &spaced.path)).unwrap();
    assert_eq!(r.git(&["show", ": draft.txt"]), "先頭空白あり");
    assert_eq!(
        r.status()
            .changes
            .iter()
            .find(|f| f.path == "draft.txt")
            .unwrap()
            .work_status,
        "U"
    );
}

#[test]
fn staged_rename_keeps_the_new_japanese_path() {
    let r = Repo::seeded();
    let dest = "新しい メモ.txt";
    r.git(&["mv", "note.txt", dest]);
    let files = r.status().changes;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].index_status, "R");
    assert_eq!(files[0].path, dest);
    assert_eq!(files[0].orig_path.as_deref(), Some("note.txt"));
    block_on(git::commit_changes(r.path(), "名前変更", false)).unwrap();
    let committed = block_on(git::get_commit_files(r.path(), "HEAD")).unwrap();
    assert_eq!(committed[0].path, dest);
    assert_eq!(committed[0].status, "R");
}

#[test]
fn staged_rename_unstage_restores_original_path_from_index() {
    let r = Repo::seeded();
    r.git(&["mv", "note.txt", "renamed.txt"]);
    let file = &r.status().changes[0];
    assert_eq!(file.path, "renamed.txt");
    assert_eq!(file.orig_path.as_deref(), Some("note.txt"));

    block_on(git::unstage_file_with_orig(
        r.path(),
        &file.path,
        file.orig_path.as_deref(),
    ))
    .unwrap();

    let after = r.status().changes;
    assert!(after.iter().all(|c| !c.staged), "元ファイルの削除がステージに残らないこと: {after:?}");
    assert!(after.iter().any(|c| c.path == "note.txt" && c.work_status == "D"));
    assert!(after.iter().any(|c| c.path == "renamed.txt" && c.work_status == "U"));
}

#[test]
fn binary_file_has_no_selectable_lines_before_or_after_staging() {
    let r = Repo::new();
    fs::write(r.0.join("image.bin"), b"A\0B").unwrap();
    for staged in [false, true] {
        if staged {
            block_on(git::stage_all(r.path())).unwrap();
        }
        let diff = block_on(git::get_working_diff(
            r.path(),
            "image.bin",
            staged,
            !staged,
            false,
        ))
        .unwrap();
        assert!(diff.is_binary && diff.hunks.is_empty());
        assert_eq!((diff.additions, diff.deletions), (0, 0));
    }
}

#[test]
fn working_diff_rejects_paths_outside_repo_and_caps_large_images() {
    let r = Repo::seeded();
    for bad in ["../outside.txt", "/etc/passwd", "C:\\Windows\\win.ini", ".."] {
        assert!(
            block_on(git::get_working_diff(r.path(), bad, false, true, false)).is_err(),
            "{bad}"
        );
    }
    // 8MB 超の未追跡画像は本文を読み込まず too_large 扱いになる
    let mut big = vec![0u8; 8 * 1024 * 1024 + 16];
    big[..4].copy_from_slice(b"\x89PNG");
    fs::write(r.0.join("huge.png"), &big).unwrap();
    let diff = block_on(git::get_working_diff(r.path(), "huge.png", false, true, false)).unwrap();
    assert!(diff.is_binary);
    let img = diff.image_diff.expect("image_diff");
    assert!(img.too_large);
    assert!(img.after.is_none());
    assert_eq!(img.after_bytes, Some(big.len() as u64));
}

#[test]
fn empty_message_does_not_consume_staged_changes() {
    let r = Repo::seeded();
    r.write("note.txt", "new\n");
    block_on(git::stage_all(r.path())).unwrap();
    assert!(block_on(git::commit_changes(r.path(), " \n\t ", false)).is_err());
    assert_eq!(r.git(&["rev-list", "--count", "HEAD"]), "1");
    assert!(r.status().changes[0].staged);
}

#[test]
fn amend_replaces_head_without_creating_a_second_commit() {
    let r = Repo::seeded();
    let before = r.git(&["rev-parse", "HEAD"]);
    block_on(git::commit_changes(
        r.path(),
        "修正後\n\n本文1\n本文2",
        true,
    ))
    .unwrap();
    let detail = block_on(git::get_commit_detail(r.path(), "HEAD")).unwrap();
    assert_ne!(detail.hash, before);
    assert_eq!(detail.subject, "修正後");
    assert_eq!(detail.body, "本文1\n本文2");
    assert_eq!(r.git(&["rev-list", "--count", "HEAD"]), "1");
}

#[test]
fn undo_restores_the_message_and_preserves_later_work() {
    let r = Repo::seeded();
    let original = r.git(&["rev-parse", "HEAD"]);
    r.commit("note.txt", "second\n", "件名\n\nメッセージ");
    r.write("note.txt", "third\n");
    let message = block_on(ext_stash::undo_last_commit(r.path().into())).unwrap();
    assert_eq!(message, "件名\n\nメッセージ");
    assert_eq!(r.git(&["rev-parse", "HEAD"]), original);
    assert_eq!(r.git(&["show", ":note.txt"]), "second");
    assert_eq!(r.read("note.txt"), "third\n");
}

#[test]
fn undo_first_commit_is_rejected() {
    let r = Repo::seeded();
    let info = block_on(ext_stash::undo_commit_info(r.path().into())).unwrap();
    assert!(!info.has_parent);
    assert!(block_on(ext_stash::undo_last_commit(r.path().into())).is_err());
    assert!(r.status().changes.is_empty());
}

#[test]
fn nested_repository_is_protected_from_discard() {
    let r = Repo::seeded();
    r.git(&["init", "-q", "--template=", "nested"]);
    r.write("nested/important.txt", "残す");
    let result = block_on(git::discard_file(r.path(), "nested/", true));
    assert!(result.is_err());
    assert_eq!(r.read("nested/important.txt"), "残す");
}

#[test]
fn stash_pop_restores_untracked_files_only_when_requested() {
    let r = Repo::seeded();
    r.write("new.txt", "未追跡\n");
    r.write("note.txt", "作業中\n");
    block_on(ext_stash::stash_push_ext(
        r.path().into(),
        Some("一時保存".into()),
        Some(true),
    ))
    .unwrap();
    assert!(
        r.status().changes.is_empty(),
        "{}",
        r.git(&["status", "--short"])
    );
    let list = r.stashes();
    assert_eq!(list[0].message, "一時保存");
    block_on(ext_stash::stash_pop(
        r.path().into(),
        0,
        Some(list[0].sha.clone()),
    ))
    .unwrap();
    assert_eq!(r.read("note.txt"), "作業中\n");
    assert_eq!(r.read("new.txt"), "未追跡\n");
    assert!(r.stashes().is_empty());
}

#[test]
fn branch_switch_stash_clears_untracked_files_but_preserves_ignored_files() {
    // 切り替え先に同名のファイルがあると、退避漏れによって checkout が失敗する。
    let r = Repo::seeded();
    r.git(&["switch", "-qc", "target"]);
    r.commit("new.txt", "target\n", "target file");
    r.git(&["switch", "-q", "main"]);
    r.write(".git/empty-ignore", "local.tmp\n");
    r.write("local.tmp", "ignored\n");
    r.write("new.txt", "work\n");
    block_on(git::stash_push(r.path())).unwrap();
    r.git(&["switch", "-q", "target"]);
    assert_eq!(r.read("new.txt"), "target\n");
    assert_eq!(r.read("local.tmp"), "ignored\n");
    assert_eq!(r.git(&["show", "stash@{0}^3:new.txt"]), "work");
}

#[test]
fn stash_apply_keeps_the_entry_and_leaves_untracked_files_alone() {
    let r = Repo::seeded();
    r.write("note.txt", "保存分\n");
    r.write("new.txt", "保存対象外\n");
    block_on(ext_stash::stash_push_ext(
        r.path().into(),
        None,
        Some(false),
    ))
    .unwrap();
    assert_eq!(r.read("note.txt"), "original\n");
    assert_eq!(r.read("new.txt"), "保存対象外\n");
    let sha = r.stashes()[0].sha.clone();
    block_on(ext_stash::stash_apply(
        r.path().into(),
        0,
        Some(sha.clone()),
    ))
    .unwrap();
    assert_eq!(r.read("note.txt"), "保存分\n");
    assert_eq!(r.stashes()[0].sha, sha);
}

#[test]
fn stale_stash_index_never_applies_or_drops_a_different_entry() {
    let r = Repo::seeded();
    // 他のクライアントが退避すると、画面の stash@{0} は実際には stash@{1} になる。
    r.write("note.txt", "first\n");
    r.git(&["stash", "push", "-m", "first"]);
    let old = r.stashes()[0].sha.clone();
    r.write("note.txt", "second\n");
    r.git(&["stash", "push", "-m", "second"]);
    let path = r.path().to_string();
    assert!(block_on(ext_stash::stash_drop(path.clone(), 0, Some(old.clone()))).is_err());
    assert!(block_on(ext_stash::stash_pop(path.clone(), 0, Some(old.clone()))).is_err());
    assert!(block_on(ext_stash::stash_apply(path.clone(), 0, Some(old.clone()))).is_err());
    assert_eq!(r.stashes().len(), 2);
    assert_eq!(r.read("note.txt"), "original\n");
    block_on(ext_stash::stash_drop(path, 1, Some(old))).unwrap();
    assert_eq!(r.stashes()[0].message, "second");
}

#[test]
fn conflicting_pop_keeps_the_stash_for_recovery() {
    let r = Repo::seeded();
    r.write("note.txt", "stash\n");
    r.git(&["stash", "push", "-m", "saved"]);
    let sha = r.stashes()[0].sha.clone();
    r.commit("note.txt", "branch\n", "競合する変更");
    let err = block_on(ext_stash::stash_pop(r.path().into(), 0, Some(sha.clone()))).unwrap_err();
    assert!(err.contains("note.txt"));
    assert_eq!(r.stashes()[0].sha, sha);
    assert!(r.status().changes[0].conflicted);
}

#[test]
fn unmerged_branch_requires_force_and_current_branch_cannot_be_deleted() {
    let r = Repo::seeded();
    let path = r.path().to_owned();
    block_on(git::create_branch(&path, "feature/a")).unwrap();
    r.commit("change.txt", "a\n", "新規変更");
    assert!(block_on(ext_branches::ext_delete_branch(
        path.clone(),
        "feature/a".into(),
        true
    ))
    .is_err());
    block_on(git::checkout_branch(&path, "main", false)).unwrap();
    let err = block_on(ext_branches::ext_delete_branch(
        path.clone(),
        "feature/a".into(),
        false,
    ))
    .unwrap_err();
    assert!(err.starts_with("UNMERGED:"), "{err}");
    assert_ne!(r.git(&["branch", "--list", "feature/a"]), "");
    block_on(ext_branches::ext_delete_branch(
        path,
        "feature/a".into(),
        true,
    ))
    .unwrap();
    assert_eq!(r.git(&["branch", "--list", "feature/a"]), "");
}

#[test]
fn merge_conflict_and_abort_restore_the_previous_state() {
    let r = Repo::seeded();
    r.git(&["checkout", "-qb", "topic"]);
    r.commit("note.txt", "topic\n", "別の変更");
    r.git(&["checkout", "-q", "main"]);
    r.commit("note.txt", "main\n", "元の変更");
    let before = r.git(&["rev-parse", "HEAD"]);
    let err = block_on(ext_branches::ext_merge_branch(
        r.path().into(),
        "topic".into(),
    ))
    .unwrap_err();
    assert_eq!(err, "CONFLICT:note.txt");
    let during = r.status();
    assert_eq!(during.operation.as_deref(), Some("merge"));
    assert_eq!(during.changes[0].work_status, "!");
    block_on(ext_branches::ext_merge_abort(r.path().into())).unwrap();
    assert_eq!(r.git(&["rev-parse", "HEAD"]), before);
    assert_eq!(r.read("note.txt"), "main\n");
    assert!(r.status().operation.is_none());
    assert!(r.status().changes.is_empty());
}

#[test]
fn history_follows_renames_across_page_boundaries() {
    let r = Repo::seeded();
    let new_name = "リネーム 後.txt";
    r.git(&["mv", "note.txt", new_name]);
    r.git(&["commit", "-qm", "移動"]);
    r.commit(new_name, "edit\n", "修正");
    let page = |skip| {
        block_on(ext_history::get_file_history(
            r.path().into(),
            new_name.into(),
            skip,
            2,
        ))
        .unwrap()
    };
    let first = page(0);
    assert!(first.has_more);
    assert_eq!(first.entries.len(), 2);
    let rename = &first.entries[1];
    assert_eq!(rename.path, new_name);
    assert_eq!(rename.old_path.as_deref(), Some("note.txt"));
    let last = page(2);
    assert!(!last.has_more);
    assert_eq!(last.entries.len(), 1);
    assert_eq!(last.entries[0].path, "note.txt");
}

#[test]
fn blame_distinguishes_uncommitted_lines_from_head() {
    let r = Repo::seeded();
    r.write("note.txt", "original\n未コミット\n");
    let blame = |rev| {
        block_on(ext_history::get_file_blame(
            r.path().into(),
            "note.txt".into(),
            rev,
        ))
        .unwrap()
    };
    let current = blame(None);
    assert_eq!(current.lines.len(), 2);
    assert!(!current.commits[&current.lines[0].hash].uncommitted);
    assert!(current.commits[&current.lines[1].hash].uncommitted);
    assert_eq!(current.lines[1].text, "未コミット");
    assert_eq!(blame(Some("HEAD".into())).lines.len(), 1);
}

#[test]
fn search_uses_literal_message_but_glob_path() {
    let r = Repo::seeded();
    r.commit("one.rs", "1\n", "fix [ui] first");
    r.commit("other.txt", "2\n", "fix [ui] second");
    r.commit("two.rs", "3\n", "fix u third");
    let result = block_on(ext_search::search_commits(
        r.path().into(),
        Some("[ui]".into()),
        None,
        Some("*.rs".into()),
        None,
        None,
        None,
        None,
    ))
    .unwrap();
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].subject, "fix [ui] first");
}

#[test]
fn search_limit_does_not_hide_the_last_page_or_duplicate_hash_hits() {
    let r = Repo::seeded();
    let hash = r.git(&["rev-parse", "HEAD"]);
    r.commit("two.txt", "2\n", "second");
    let search = |text, limit| {
        block_on(ext_search::search_commits(
            r.path().into(),
            text,
            None,
            None,
            None,
            None,
            None,
            Some(limit),
        ))
        .unwrap()
    };
    let first = search(None, 1);
    assert_eq!(first.hits.len(), 1);
    assert!(first.has_more);
    assert!(!search(None, 2).has_more);
    let by_hash = search(Some(hash[..9].into()), 2);
    assert_eq!(by_hash.hits.len(), 1);
    assert_eq!(by_hash.hits[0].hash, hash);
}

#[test]
fn recent_undo_checks_branch_head_and_remote_and_keeps_edits() {
    use ext_stash::{commit_with_receipt, undo_recent_commit};
    let r = Repo::seeded();
    let commit = |body: &str| {
        r.write("note.txt", body);
        r.git(&["add", "note.txt"]);
        block_on(commit_with_receipt(r.path(), body, false))
            .unwrap()
            .unwrap()
    };
    let undo = |receipt| block_on(undo_recent_commit(r.path().into(), receipt));
    let first = commit("first");
    let other = commit("second");
    assert!(undo(first).is_err());
    r.git(&["checkout", "-qb", "other"]);
    assert!(undo(other).is_err());
    r.git(&["checkout", "-q", "main"]);
    let pushed = commit("pushed");
    r.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    assert!(undo(pushed).is_err());
    let last = commit("last");
    r.write("note.txt", "later");
    assert_eq!(undo(last).unwrap(), "last");
    assert_eq!(r.git(&["show", "HEAD:note.txt"]), "pushed");
    assert_eq!(r.git(&["show", ":note.txt"]), "last");
    assert_eq!(r.read("note.txt"), "later");
}

#[test]
fn split_keeps_exact_staged_version_and_rejects_stale_or_partial_omissions() {
    use crate::ext_ai::{apply_split, staged_diff};
    let r = Repo::seeded();
    r.write("note.txt", "first");
    r.write("file[1].md", "second");
    r.git(&["add", "."]);
    let id = block_on(staged_diff(r.path())).unwrap().preview_id();
    let choose = |file: &str| {
        block_on(apply_split(
            r.path().into(),
            id,
            "main".into(),
            vec![vec![file.into()]],
        ))
    };
    r.write("note.txt", "later");
    assert!(choose("file[1].md").is_err());
    assert_eq!(r.git(&["show", ":note.txt"]), "first");
    let tree = choose("note.txt").unwrap();
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "note.txt");
    assert_eq!(r.git(&["show", ":note.txt"]), "first");
    assert_eq!(r.read("note.txt"), "later");
    assert_eq!(r.read("file[1].md"), "second");
    r.git(&["add", "."]);
    assert!(choose("note.txt").is_err());
    let next = || {
        block_on(crate::ext_ai::continue_split(
            r.path().into(),
            "main".into(),
            tree.clone(),
            vec![vec!["file[1].md".into()]],
        ))
    };
    assert!(next().is_err());
    r.git(&["reset", "-q", "--", "file[1].md"]);
    r.git(&["commit", "-qm", "first"]);
    r.write("file[1].md", "modified");
    assert!(next().is_err());
    r.write("file[1].md", "second");
    next().unwrap();
    assert_eq!(r.git(&["show", ":file[1].md"]), "second");
    r.commit("file[1].md", "other", "intervening change");
    r.write("file[1].md", "second");
    assert!(next().is_err());
}

#[test]
fn worktree_review_and_safe_removal() {
    use crate::ext_worktrees::*;
    let repo = Repo::seeded();
    let root = repo.path().to_owned();
    let path = repo.0.join("AI 作業").to_string_lossy().replace('\\', "/");
    let base = "refs/heads/main".to_owned();
    let branch = "codex/test".to_owned();
    block_on(worktree_add(
        root.clone(),
        path.clone(),
        branch.clone(),
        base.clone(),
        false,
    ))
    .unwrap();
    let path = block_on(worktree_list(root.clone(), base.clone()))
        .unwrap()
        .trees[1]
        .path
        .clone();
    let commit = |args: &[&str]| {
        let mut args_here = vec!["-C", &path];
        args_here.extend_from_slice(args);
        repo.git(&args_here)
    };
    let note = PathBuf::from(&path).join("note.txt");
    #[cfg(windows)]
    {
        let command = crate::explorer_folder_command(&path);
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(args.len(), 1);
        assert!(!args[0].to_string_lossy().contains('/'));
        assert_eq!(
            fs::canonicalize(args[0]).unwrap(),
            fs::canonicalize(&path).unwrap()
        );
    }
    fs::write(&note, "updated\n").unwrap();
    commit(&["commit", "-qam", "AI change"]);
    let fork = repo.git(&["rev-parse", "HEAD"]);
    repo.commit("main-only.txt", "main\n", "advance main independently");
    let head = commit(&["rev-parse", "HEAD"]);
    let remove = || {
        block_on(worktree_remove(
            root.clone(),
            path.clone(),
            head.clone(),
            branch.clone(),
        ))
    };
    fs::write(&note, "updated\nadded\n").unwrap();
    let new = PathBuf::from(&path).join("new [1].txt");
    fs::write(&new, "new\n").unwrap();
    let overview = block_on(worktree_list(root.clone(), String::new())).unwrap();
    assert!(overview.overlaps.is_empty());
    repo.write("note.txt", "overlap\n");
    let overlap = block_on(worktree_list(root.clone(), String::new())).unwrap();
    assert_eq!(overlap.overlaps.len(), 1);
    assert_eq!(overlap.overlaps[0].path, "note.txt");
    assert!(overlap.overlaps[0].nearby);
    repo.write("note.txt", "original\n");
    assert_eq!(overview.trees.len(), 2);
    assert_eq!(overview.trees[1].changes.len(), 2);
    assert_eq!(
        block_on(worktree_commits(path.clone(), base.clone(), 0))
            .unwrap()
            .len(),
        1
    );
    let result = block_on(worktree_compare(path.clone(), base.clone())).unwrap();
    assert_eq!(result.start, fork);
    assert!(result.files.iter().all(|f| f.path != "main-only.txt"));
    assert_eq!(result.files.len(), 2);
    let diff = block_on(worktree_diff(path.clone(), result.start, "note.txt".into())).unwrap();
    assert_eq!((diff.additions, diff.deletions), (2, 1));
    assert!(remove().is_err());
    commit(&["restore", "note.txt"]);
    fs::remove_file(new).unwrap();
    assert!(block_on(worktree_remove(
        path.clone(),
        path.clone(),
        head.clone(),
        branch.clone()
    ))
    .is_err());
    remove().unwrap();
    assert_eq!(repo.git(&["rev-parse", &branch]), head);
    block_on(worktree_add(root, path, branch, base, true)).unwrap();
}

#[test]
fn worktree_protects_unreferenced_head_and_ignored_files() {
    use crate::ext_worktrees::worktree_remove;
    let repo = Repo::seeded();
    repo.git(&["worktree", "add", "--detach", "detached"]);
    let path = block_on(crate::ext_worktrees::worktree_list(
        repo.path().into(),
        String::new(),
    ))
    .unwrap()
    .trees[1]
        .path
        .clone();
    repo.git(&[
        "-C",
        "detached",
        "commit",
        "--allow-empty",
        "-qm",
        "detached",
    ]);
    let head = repo.git(&["-C", "detached", "rev-parse", "HEAD"]);
    let remove = || {
        block_on(worktree_remove(
            repo.path().into(),
            path.clone(),
            head.clone(),
            String::new(),
        ))
    };
    assert!(remove().unwrap_err().contains("Detached HEAD"));
    repo.git(&["branch", "saved", &head]);
    fs::create_dir_all(repo.0.join(".git/info")).unwrap();
    repo.write(".git/info/exclude", "ignored.txt\n");
    repo.write("detached/ignored.txt", "keep");
    assert!(remove().unwrap_err().contains("ignore"));
    assert_eq!(repo.read("detached/ignored.txt"), "keep");
}

#[test]
fn merge_conflict_resolve_ours_theirs_and_continue() {
    let repo = Repo::seeded();
    repo.commit("keep.txt", "base\n", "add keep");
    repo.commit("gone.txt", "base\n", "add gone");
    repo.git(&["checkout", "-qb", "feature"]);
    repo.commit("note.txt", "feature-note\n", "feature note");
    repo.commit("keep.txt", "feature-keep\n", "feature keep");
    repo.git(&["rm", "-q", "gone.txt"]);
    repo.git(&["commit", "-qm", "feature removes gone"]);

    repo.git(&["checkout", "-q", "main"]);
    repo.commit("note.txt", "main-note\n", "main note");
    repo.commit("keep.txt", "main-keep\n", "main keep");
    repo.commit("gone.txt", "main-edited-gone\n", "main edits gone");

    let err = block_on(ext_branches::ext_merge_branch(repo.path().into(), "feature".into())).unwrap_err();
    assert!(err.starts_with("CONFLICT:"));

    let st = repo.status();
    assert_eq!(st.operation.as_deref(), Some("merge"));
    assert!(st.changes.iter().filter(|c| c.conflicted).count() == 3);

    // 未解消の競合が残っているうちは continue できない
    assert!(block_on(ext_ctxmenu::ctx_continue_op(repo.path().into(), "merge".into())).is_err());

    // note.txt は ours、keep.txt は theirs、gone.txt (modify/delete) は theirs (削除) を採用
    block_on(ext_ctxmenu::ctx_resolve_conflict(repo.path().into(), "note.txt".into(), "ours".into())).unwrap();
    block_on(ext_ctxmenu::ctx_resolve_conflict(repo.path().into(), "keep.txt".into(), "theirs".into())).unwrap();
    block_on(ext_ctxmenu::ctx_resolve_conflict(repo.path().into(), "gone.txt".into(), "theirs".into())).unwrap();

    block_on(ext_ctxmenu::ctx_continue_op(repo.path().into(), "merge".into())).unwrap();

    let after = repo.status();
    assert_eq!(after.operation, None);
    assert!(after.changes.is_empty());
    assert_eq!(repo.read("note.txt"), "main-note\n");
    assert_eq!(repo.read("keep.txt"), "feature-keep\n");
    assert!(!repo.0.join("gone.txt").exists());
}

#[test]
fn rebase_conflict_resolve_continue_skip_and_abort() {
    let repo = Repo::seeded();
    repo.git(&["checkout", "-qb", "topic"]);
    repo.commit("note.txt", "topic-1\n", "topic first");
    repo.commit("note.txt", "topic-2\n", "topic second");

    repo.git(&["checkout", "-q", "main"]);
    repo.commit("note.txt", "main-1\n", "main update");

    repo.git(&["checkout", "-q", "topic"]);
    let err = block_on(ext_logview::lv_rebase(repo.path().into(), "main".into())).unwrap_err();
    assert!(err.starts_with("CONFLICT:"));

    // rebase-merge を検出して operation == "rebase" を返す
    let st = repo.status();
    assert_eq!(st.operation.as_deref(), Some("rebase"));
    assert!(st.changes.iter().any(|c| c.path == "note.txt" && c.conflicted));

    // 1 つ目のコミットは ours (リベース先 main-1) を採用して続行 -> 2 つ目で確実に競合する
    block_on(ext_ctxmenu::ctx_resolve_conflict(repo.path().into(), "note.txt".into(), "ours".into())).unwrap();
    let next_err = block_on(ext_ctxmenu::ctx_continue_op(repo.path().into(), "rebase".into())).unwrap_err();
    assert!(next_err.starts_with("CONFLICT:"), "unexpected error: {next_err}");
    // 2 つ目のコミットをスキップしてリベースを完了
    block_on(ext_ctxmenu::ctx_skip_op(repo.path().into(), "rebase".into())).unwrap();

    let done = repo.status();
    assert_eq!(done.operation, None);
    assert_eq!(repo.read("note.txt"), "main-1\n");

    // 別ブランチでリベース競合 -> abort で元の HEAD に戻る
    repo.git(&["checkout", "-qb", "abort-case", "main~1"]);
    repo.commit("note.txt", "abort-side\n", "abort side");
    let before_head = repo.git(&["rev-parse", "HEAD"]);
    assert!(block_on(ext_logview::lv_rebase(repo.path().into(), "main".into())).unwrap_err().starts_with("CONFLICT:"));
    assert_eq!(repo.status().operation.as_deref(), Some("rebase"));
    block_on(ext_ctxmenu::ctx_abort_op(repo.path().into(), "rebase".into())).unwrap();
    assert_eq!(repo.status().operation, None);
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), before_head);
}

#[test]
fn cherry_pick_conflict_resolve_and_continue() {
    let repo = Repo::seeded();
    repo.git(&["checkout", "-qb", "pick-src"]);
    repo.commit("note.txt", "from-src\n", "source commit");
    let src_hash = repo.git(&["rev-parse", "HEAD"]);

    repo.git(&["checkout", "-q", "main"]);
    repo.commit("note.txt", "on-main\n", "main commit");

    let err = block_on(ext_ctxmenu::ctx_cherry_pick(repo.path().into(), src_hash)).unwrap_err();
    assert!(err.starts_with("CONFLICT:"));
    assert_eq!(repo.status().operation.as_deref(), Some("cherry-pick"));

    block_on(ext_ctxmenu::ctx_resolve_conflict(repo.path().into(), "note.txt".into(), "theirs".into())).unwrap();
    block_on(ext_ctxmenu::ctx_continue_op(repo.path().into(), "cherry-pick".into())).unwrap();

    assert_eq!(repo.status().operation, None);
    assert_eq!(repo.read("note.txt"), "from-src\n");
}

#[test]
fn force_with_lease_push_and_pull_modes() {
    let remote = Repo::new();
    remote.git(&["config", "--local", "receive.denyCurrentBranch", "ignore"]);
    let bare_path = remote.0.join("bare.git");
    remote.git(&["init", "--bare", "-q", bare_path.to_str().unwrap()]);

    let a = Repo::seeded();
    a.git(&["remote", "add", "origin", bare_path.to_str().unwrap()]);
    block_on(ext_branches::ext_push_branch(a.path().into(), git::Progress::new(|_| Ok(())), None)).unwrap();

    // 第 2 クライアント b を作成してリモートから取得
    let b = Repo::new();
    b.git(&["remote", "add", "origin", bare_path.to_str().unwrap()]);
    b.git(&["fetch", "-q", "origin"]);
    b.git(&["checkout", "-q", "-B", "main", "origin/main"]);

    // a がコミットして Push
    a.commit("a.txt", "from-a\n", "commit a");
    block_on(ext_branches::ext_push_branch(a.path().into(), git::Progress::new(|_| Ok(())), None)).unwrap();

    // b は独自コミットを積んだ状態で --ff-only は失敗し、--rebase は成功する
    b.commit("b.txt", "from-b\n", "commit b");
    assert!(block_on(git::pull_repo(b.path(), git::Progress::new(|_| Ok(())), Some("invalid"))).is_err());
    assert!(block_on(git::pull_repo(b.path(), git::Progress::new(|_| Ok(())), Some("ff-only"))).is_err());
    block_on(git::pull_repo(b.path(), git::Progress::new(|_| Ok(())), Some("rebase"))).unwrap();
    assert!(b.0.join("a.txt").exists() && b.0.join("b.txt").exists());
    // マージコミットが作られず直線履歴であること
    assert_eq!(b.git(&["rev-list", "--merges", "--count", "HEAD"]), "0");

    // b を Push 後、a で amend すると通常 Push は拒否される
    block_on(ext_branches::ext_push_branch(b.path().into(), git::Progress::new(|_| Ok(())), None)).unwrap();
    a.commit("a.txt", "amended-a\n", "amend a");
    a.git(&["commit", "--amend", "-qm", "amended a"]);
    assert!(block_on(ext_branches::ext_push_branch(a.path().into(), git::Progress::new(|_| Ok(())), None)).is_err());
    // a はまだ b の Push を fetch していないため --force-with-lease も安全に拒否される
    assert!(block_on(ext_branches::ext_push_branch(a.path().into(), git::Progress::new(|_| Ok(())), Some(true))).is_err());

    // b で直前コミットを amend した場合はリモートと一致しているので --force-with-lease が成功する
    b.git(&["commit", "--amend", "-qm", "amended b"]);
    assert!(block_on(ext_branches::ext_push_branch(b.path().into(), git::Progress::new(|_| Ok(())), None)).is_err());
    block_on(ext_branches::ext_push_branch(b.path().into(), git::Progress::new(|_| Ok(())), Some(true))).unwrap();
    assert_eq!(
        b.git(&["rev-parse", "HEAD"]),
        b.git(&["rev-parse", "origin/main"])
    );
}

#[test]
fn tag_create_push_and_delete_local_and_remote() {
    let remote = Repo::new();
    let bare_path = remote.0.join("bare.git");
    remote.git(&["init", "--bare", "-q", bare_path.to_str().unwrap()]);

    let repo = Repo::seeded();
    repo.git(&["remote", "add", "origin", bare_path.to_str().unwrap()]);
    block_on(ext_branches::ext_push_branch(repo.path().into(), git::Progress::new(|_| Ok(())), None)).unwrap();

    // タグと同名のブランチを作って Push しておき、タグ操作がブランチを壊さないことを検証する
    repo.git(&["branch", "v1.0"]);
    repo.git(&["push", "-q", "origin", "refs/heads/v1.0"]);

    let head = repo.git(&["rev-parse", "HEAD"]);
    block_on(ext_ctxmenu::ctx_create_tag(repo.path().into(), "v1.0".into(), head.clone(), Some("release 1.0".into()))).unwrap();
    block_on(ext_ctxmenu::ctx_push_tag(repo.path().into(), "v1.0".into(), None, git::Progress::new(|_| Ok(())))).unwrap();

    let remote_tags = repo.git(&["ls-remote", "--tags", "origin", "refs/tags/v1.0"]);
    assert!(!remote_tags.is_empty());

    // リモートタグ削除後も同名のリモートブランチは残っていること
    block_on(ext_ctxmenu::ctx_delete_remote_tag(repo.path().into(), "v1.0".into(), None)).unwrap();
    assert!(repo.git(&["ls-remote", "--tags", "origin", "refs/tags/v1.0"]).is_empty());
    assert!(!repo.git(&["ls-remote", "--heads", "origin", "refs/heads/v1.0"]).is_empty());

    // ローカルタグ削除
    block_on(ext_ctxmenu::ctx_delete_tag(repo.path().into(), "v1.0".into())).unwrap();
    assert!(repo.git(&["tag", "-l", "v1.0"]).is_empty());
}

#[test]
fn ignore_whitespace_diff_hides_indent_only_changes() {
    let repo = Repo::seeded();
    repo.commit("code.rs", "fn main() {\n    println!(\"hi\");\n}\n", "initial code");
    // インデントのみ変更
    repo.write("code.rs", "fn main() {\n        println!(\"hi\");\n}\n");

    let normal = block_on(git::get_working_diff(repo.path(), "code.rs", false, false, false)).unwrap();
    assert!(!normal.hunks.is_empty());
    let ignored = block_on(git::get_working_diff(repo.path(), "code.rs", false, false, true)).unwrap();
    assert!(ignored.hunks.is_empty());

    repo.git(&["add", "code.rs"]);
    repo.git(&["commit", "-qm", "reindent"]);
    let head = repo.git(&["rev-parse", "HEAD"]);
    let commit_normal = block_on(git::get_commit_file_diff(repo.path(), &head, "code.rs", false)).unwrap();
    assert!(!commit_normal.hunks.is_empty());
    let commit_ignored = block_on(git::get_commit_file_diff(repo.path(), &head, "code.rs", true)).unwrap();
    assert!(commit_ignored.hunks.is_empty());
}

#[test]
fn image_diff_encodes_before_and_after_png_data_urls() {
    // バイナリ判定 (0x00 を含む) される PNG ヘッダ付きダミーバイト列
    let png_v1: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01version1";
    let png_v2: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01version2-updated";

    let repo = Repo::seeded();
    // 未追跡 PNG
    fs::write(repo.0.join("icon.png"), png_v1).unwrap();
    let untracked = block_on(git::get_working_diff(repo.path(), "icon.png", false, true, false)).unwrap();
    assert!(untracked.is_binary);
    let img_u = untracked.image_diff.expect("untracked PNG should include image_diff");
    assert!(img_u.before.is_none());
    assert!(img_u.after.as_deref().unwrap().starts_with("data:image/png;base64,"));
    assert_eq!(img_u.after_bytes, Some(png_v1.len() as u64));
    assert!(!img_u.too_large);

    repo.git(&["add", "icon.png"]);
    repo.git(&["commit", "-qm", "add icon"]);

    // 更新 (未ステージ)
    fs::write(repo.0.join("icon.png"), png_v2).unwrap();
    let unstaged = block_on(git::get_working_diff(repo.path(), "icon.png", false, false, false)).unwrap();
    let img_w = unstaged.image_diff.expect("modified PNG should include image_diff");
    assert!(img_w.before.as_deref().unwrap().starts_with("data:image/png;base64,"));
    assert!(img_w.after.as_deref().unwrap().starts_with("data:image/png;base64,"));
    assert_ne!(img_w.before, img_w.after);
    assert_eq!(img_w.before_bytes, Some(png_v1.len() as u64));
    assert_eq!(img_w.after_bytes, Some(png_v2.len() as u64));

    // コミット差分でも before / after 両方取れること
    repo.git(&["add", "icon.png"]);
    repo.git(&["commit", "-qm", "update icon"]);
    let head = repo.git(&["rev-parse", "HEAD"]);
    let commit_diff = block_on(git::get_commit_file_diff(repo.path(), &head, "icon.png", false)).unwrap();
    let img_c = commit_diff.image_diff.expect("commit PNG diff should include image_diff");
    assert_eq!(img_c.before, img_w.before);
    assert_eq!(img_c.after, img_w.after);
}

#[test]
fn restore_file_at_commit_restores_old_version_and_rejects_missing() {
    let repo = Repo::seeded();
    repo.commit("target.txt", "v1\n", "v1");
    let v1 = repo.git(&["rev-parse", "HEAD"]);
    repo.commit("other.txt", "keep-other\n", "add other");
    repo.commit("target.txt", "v2\n", "v2");

    // 存在しないファイルや不正パスは拒否
    assert!(block_on(ext_ctxmenu::ctx_restore_file_at(repo.path().into(), v1.clone(), "other.txt".into())).is_err());
    assert!(block_on(ext_ctxmenu::ctx_restore_file_at(repo.path().into(), v1.clone(), "../escape.txt".into())).is_err());

    // v1 時点の target.txt だけを復元
    block_on(ext_ctxmenu::ctx_restore_file_at(repo.path().into(), v1, "target.txt".into())).unwrap();
    assert_eq!(repo.read("target.txt"), "v1\n");
    assert_eq!(repo.read("other.txt"), "keep-other\n");
}
