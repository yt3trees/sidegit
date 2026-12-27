// Feature module: hunk-level / line-level staging (git apply based)
use std::collections::HashSet;
use std::io::Write;
use std::process::{Command, Stdio};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
struct HLine {
    kind: u8, // b'+' | b'-' | b' '
    text: Vec<u8>,
    no_eol: bool, // 直後に "\ No newline at end of file" が付く
}

#[derive(Debug, Clone)]
struct Hunk {
    header: String,
    old_start: u32,
    new_start: u32,
    section: String, // "@@ ... @@" の後ろ (関数名など)
    lines: Vec<HLine>,
}

#[derive(Debug, Clone)]
struct ParsedDiff {
    file_header: Vec<Vec<u8>>,
    hunks: Vec<Hunk>,
}

fn parse_range(s: &str) -> Option<u32> {
    // "-12,3" / "+12" -> 12
    s[1..].split(',').next()?.parse().ok()
}

/// raw な `git diff` 出力をバイト単位で解析する (CRLF や非 UTF-8 を壊さない)。
/// 行のインデックスは UI 側 (parse_unified_diff) と同じく +/-/空白 で始まる行だけを数える。
fn parse_diff(raw: &[u8]) -> ParsedDiff {
    let mut pieces: Vec<&[u8]> = raw.split(|&b| b == b'\n').collect();
    if pieces.last().map_or(false, |p| p.is_empty()) {
        pieces.pop();
    }
    let mut file_header = Vec::new();
    let mut hunks: Vec<Hunk> = Vec::new();
    for line in pieces {
        if line.starts_with(b"@@ ") {
            let text = String::from_utf8_lossy(line).to_string();
            let parts: Vec<&str> = text.split_whitespace().collect();
            let old_start = parts.get(1).and_then(|p| parse_range(p)).unwrap_or(1);
            let new_start = parts.get(2).and_then(|p| parse_range(p)).unwrap_or(1);
            let section = text
                .splitn(3, "@@")
                .nth(2)
                .unwrap_or("")
                .to_string();
            hunks.push(Hunk {
                header: text,
                old_start,
                new_start,
                section,
                lines: Vec::new(),
            });
            continue;
        }
        match hunks.last_mut() {
            None => file_header.push(line.to_vec()),
            Some(h) => match line.first() {
                Some(&k) if k == b'+' || k == b'-' || k == b' ' => h.lines.push(HLine {
                    kind: k,
                    text: line[1..].to_vec(),
                    no_eol: false,
                }),
                Some(b'\\') => {
                    if let Some(last) = h.lines.last_mut() {
                        last.no_eol = true;
                    }
                }
                _ => {}
            },
        }
    }
    ParsedDiff { file_header, hunks }
}

fn swap_diff_side(line: &[u8], from_prefix: &[u8], to_prefix: &[u8]) -> Vec<u8> {
    if let Some(rest) = line.strip_prefix(from_prefix) {
        let mut out = Vec::with_capacity(to_prefix.len() + rest.len());
        out.extend_from_slice(to_prefix);
        out.extend_from_slice(rest);
        return out;
    }
    line.to_vec()
}

/// 新規ファイルの部分アンステージや削除ファイルの部分ステージでは、
/// git apply が要求する通常の変更ヘッダへ調整する (全体適用時はそのまま維持)。
fn normalize_partial_header(file_header: &[Vec<u8>], old_count: u32, new_count: u32) -> Vec<Vec<u8>> {
    let new_partial = old_count > 0 && file_header.iter().any(|h| h.as_slice() == b"--- /dev/null".as_slice());
    let del_partial = new_count > 0 && file_header.iter().any(|h| h.as_slice() == b"+++ /dev/null".as_slice());
    if !new_partial && !del_partial {
        return file_header.to_vec();
    }
    let derived_old = if new_partial {
        file_header
            .iter()
            .find(|h| h.starts_with(b"+++ "))
            .map(|p| {
                if p.starts_with(b"+++ b/") {
                    swap_diff_side(p, b"+++ b/", b"--- a/")
                } else if p.starts_with(b"+++ \"b/") {
                    swap_diff_side(p, b"+++ \"b/", b"--- \"a/")
                } else {
                    swap_diff_side(p, b"+++ ", b"--- ")
                }
            })
    } else {
        None
    };
    let derived_new = if del_partial {
        file_header
            .iter()
            .find(|h| h.starts_with(b"--- "))
            .map(|p| {
                if p.starts_with(b"--- a/") {
                    swap_diff_side(p, b"--- a/", b"+++ b/")
                } else if p.starts_with(b"--- \"a/") {
                    swap_diff_side(p, b"--- \"a/", b"+++ \"b/")
                } else {
                    swap_diff_side(p, b"--- ", b"+++ ")
                }
            })
    } else {
        None
    };

    let mut headers = Vec::with_capacity(file_header.len());
    for h in file_header {
        if new_partial && (h.starts_with(b"new file mode ") || h.starts_with(b"index ")) {
            continue;
        }
        if del_partial && (h.starts_with(b"deleted file mode ") || h.starts_with(b"index ")) {
            continue;
        }
        if new_partial && h.as_slice() == b"--- /dev/null".as_slice() {
            if let Some(ref repl) = derived_old {
                headers.push(repl.clone());
                continue;
            }
        }
        if del_partial && h.as_slice() == b"+++ /dev/null".as_slice() {
            if let Some(ref repl) = derived_new {
                headers.push(repl.clone());
                continue;
            }
        }
        headers.push(h.clone());
    }
    headers
}

/// 選択された行だけを含む単一 hunk のパッチを組み立てる。
/// reverse = false: 未選択の '+' は捨て、未選択の '-' は文脈にする (stage)。
/// reverse = true : 未選択の '-' は捨て、未選択の '+' は文脈にする (unstage / discard)。
/// 選択行に変更が 1 つもなければ None。
fn build_patch(
    file_header: &[Vec<u8>],
    hunk: &Hunk,
    selected: Option<&HashSet<usize>>,
    reverse: bool,
) -> Option<Vec<u8>> {
    let mut body: Vec<(u8, &HLine)> = Vec::new();
    let mut has_change = false;
    for (i, l) in hunk.lines.iter().enumerate() {
        let is_sel = selected.map_or(true, |s| s.contains(&i));
        let kind = match l.kind {
            b' ' => b' ',
            k if is_sel => {
                has_change = true;
                k
            }
            b'+' => {
                if reverse {
                    b' '
                } else {
                    continue;
                }
            }
            _ => {
                if reverse {
                    continue;
                } else {
                    b' '
                }
            }
        };
        body.push((kind, l));
    }
    if !has_change {
        return None;
    }
    let old_count = body.iter().filter(|(k, _)| *k != b'+').count() as u32;
    let new_count = body.iter().filter(|(k, _)| *k != b'-').count() as u32;
    // パッチを適用する側 (forward なら旧側、reverse なら新側) の開始位置を両側に使う
    let (tgt_start, tgt_count, src_count) = if reverse {
        (hunk.new_start, new_count, old_count)
    } else {
        (hunk.old_start, old_count, new_count)
    };
    let tgt_s = if tgt_count == 0 { tgt_start } else { tgt_start.max(1) };
    let src_s = if src_count == 0 { tgt_s.saturating_sub(1) } else { tgt_s.max(1) };
    let (old_s, new_s) = if reverse { (src_s, tgt_s) } else { (tgt_s, src_s) };

    let headers = normalize_partial_header(file_header, old_count, new_count);
    let mut out: Vec<u8> = Vec::new();
    for h in &headers {
        out.extend_from_slice(h);
        out.push(b'\n');
    }
    out.extend_from_slice(
        format!("@@ -{old_s},{old_count} +{new_s},{new_count} @@{}\n", hunk.section).as_bytes(),
    );
    for (k, l) in body {
        out.push(k);
        out.extend_from_slice(&l.text);
        out.push(b'\n');
        if l.no_eol {
            out.extend_from_slice(b"\\ No newline at end of file\n");
        }
    }
    Some(out)
}

fn base_command(repo_path: &str) -> Command {
    let mut cmd = Command::new("git");
    // パスはワイルドカードとして解釈しない ("[x]y.txt" の差分に "xy.txt" が混ざるのを防ぐ)
    cmd.arg("--literal-pathspecs")
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("color.ui=false")
        .current_dir(repo_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn git_diff_bytes(repo_path: &str, cached: bool, file_path: &str) -> Result<Vec<u8>, String> {
    let mut cmd = base_command(repo_path);
    cmd.args(["-c", "diff.noprefix=false", "diff", "--no-ext-diff"]);
    if cached {
        cmd.arg("--cached");
    }
    cmd.arg("--").arg(file_path);
    let out = cmd
        .output()
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn git_apply(repo_path: &str, extra: &[&str], patch: &[u8]) -> Result<(), String> {
    let mut cmd = base_command(repo_path);
    cmd.arg("apply")
        .args(["--recount", "--whitespace=nowarn"])
        .args(extra)
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(patch)
            .map_err(|e| format!("パッチの書き込みに失敗しました: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() {
            "パッチを適用できませんでした".to_string()
        } else {
            err
        })
    }
}

fn apply_hunk_blocking(
    repo_path: &str,
    file_path: &str,
    op: &str,
    hunk_index: usize,
    hunk_header: &str,
    lines: Option<Vec<usize>>,
) -> Result<(), String> {
    // stage / discard は未ステージ差分、unstage はステージ済み差分が対象
    let cached = match op {
        "stage" | "discard" => false,
        "unstage" => true,
        _ => return Err(format!("不明な操作です: {op}")),
    };
    let raw = git_diff_bytes(repo_path, cached, file_path)?;
    let parsed = parse_diff(&raw);
    let hunk = parsed
        .hunks
        .get(hunk_index)
        .ok_or_else(|| "差分が更新されています。もう一度選択してください".to_string())?;
    if hunk.header != hunk_header {
        return Err("差分が更新されています。もう一度選択してください".to_string());
    }
    let sel: Option<HashSet<usize>> = lines.map(|v| v.into_iter().collect());
    if let Some(s) = &sel {
        if s.iter().any(|&i| i >= hunk.lines.len()) {
            return Err("差分が更新されています。もう一度選択してください".to_string());
        }
    }
    let reverse = op != "stage";
    let patch = build_patch(&parsed.file_header, hunk, sel.as_ref(), reverse)
        .ok_or_else(|| "変更行が選択されていません".to_string())?;
    match op {
        "stage" => git_apply(repo_path, &["--cached"], &patch),
        "unstage" => git_apply(repo_path, &["--cached", "--reverse"], &patch),
        _ => git_apply(repo_path, &["--reverse"], &patch),
    }
}

/// hunk または選択行を stage / unstage / discard する。
/// lines が None なら hunk 全体、Some なら hunk 内の行インデックス (+/-/文脈行を数えた 0 始まり)。
#[tauri::command]
pub async fn hunk_apply(
    repo_path: String,
    file_path: String,
    op: String,
    hunk_index: usize,
    hunk_header: String,
    lines: Option<Vec<usize>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        apply_hunk_blocking(&repo_path, &file_path, &op, hunk_index, &hunk_header, lines)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const RAW: &str = "diff --git a/f.txt b/f.txt\nindex 111..222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,5 +1,6 @@ fn x\n a\n-b\n+B\n+C\n c\n d\n e\n";

    fn parsed() -> ParsedDiff {
        parse_diff(RAW.as_bytes())
    }

    #[test]
    fn parse_basic() {
        let p = parsed();
        assert_eq!(p.file_header.len(), 4);
        assert_eq!(p.hunks.len(), 1);
        let h = &p.hunks[0];
        assert_eq!(h.lines.len(), 7);
        assert_eq!((h.old_start, h.new_start), (1, 1));
        assert_eq!(h.section, " fn x");
    }

    #[test]
    fn whole_hunk_keeps_counts() {
        let p = parsed();
        let out = String::from_utf8(build_patch(&p.file_header, &p.hunks[0], None, false).unwrap()).unwrap();
        assert!(out.contains("@@ -1,5 +1,6 @@ fn x\n"));
    }

    #[test]
    fn partial_stage_drops_unselected_add_and_keeps_unselected_del_as_context() {
        let p = parsed();
        // index 2 ('+B') だけ選択: '-b' は文脈、'+C' は捨てる
        let sel: HashSet<usize> = [2].into_iter().collect();
        let out = String::from_utf8(build_patch(&p.file_header, &p.hunks[0], Some(&sel), false).unwrap()).unwrap();
        assert!(out.contains("@@ -1,5 +1,6 @@ fn x\n"), "{out}");
        assert!(out.contains("\n a\n b\n+B\n c\n"), "{out}");
        assert!(!out.contains("+C"));
    }

    #[test]
    fn partial_unstage_reverse() {
        let p = parsed();
        // index 3 ('+C') だけ選択して reverse: '+B' は文脈、'-b' は捨てる
        let sel: HashSet<usize> = [3].into_iter().collect();
        let out = String::from_utf8(build_patch(&p.file_header, &p.hunks[0], Some(&sel), true).unwrap()).unwrap();
        assert!(out.contains("@@ -1,5 +1,6 @@ fn x\n"), "{out}");
        assert!(out.contains("\n a\n B\n+C\n c\n"), "{out}");
        assert!(!out.contains("-b"));
    }

    #[test]
    fn no_change_selected_is_none() {
        let p = parsed();
        let sel: HashSet<usize> = [0].into_iter().collect();
        assert!(build_patch(&p.file_header, &p.hunks[0], Some(&sel), false).is_none());
    }

    #[test]
    fn preserves_crlf_and_no_eol() {
        let raw = b"--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\r\n+b\r\n\\ No newline at end of file\n";
        let p = parse_diff(raw);
        assert_eq!(p.hunks[0].lines.len(), 2);
        let out = build_patch(&p.file_header, &p.hunks[0], None, false).unwrap();
        assert!(out.windows(5).any(|w| w == b"+b\r\n\\"));
    }

    #[test]
    fn new_file_unstage_partial_start() {
        let raw = b"diff --git a/n b/n\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,3 @@\n+x\n+y\n+z\n";
        let p = parse_diff(raw);
        let all = String::from_utf8(build_patch(&p.file_header, &p.hunks[0], None, true).unwrap()).unwrap();
        assert!(all.contains("--- /dev/null\n"), "{all}");
        assert!(all.contains("@@ -0,0 +1,3 @@"), "{all}");
        let sel: HashSet<usize> = [1].into_iter().collect();
        let part = String::from_utf8(build_patch(&p.file_header, &p.hunks[0], Some(&sel), true).unwrap()).unwrap();
        assert!(part.contains("--- a/n\n"), "{part}");
        assert!(!part.contains("--- /dev/null"), "{part}");
        assert!(!part.contains("new file mode"), "{part}");
        assert!(part.contains("@@ -1,2 +1,3 @@"), "{part}");
    }

    #[test]
    fn end_to_end_new_and_deleted_file_partial_and_noprefix() {
        let dir = std::env::temp_dir().join(format!("sidegit_hunk_newdel_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        // diff.noprefix=true が設定されていても部分適用が壊れないこと
        sh(&dir, &["config", "diff.noprefix", "true"]);
        std::fs::write(dir.join("del.txt"), "a\nb\nc\n").unwrap();
        sh(&dir, &["add", "del.txt"]);
        sh(&dir, &["commit", "-qm", "init"]);

        let repo = dir.to_str().unwrap();

        // 新規ファイルの部分アンステージ (+y だけ外す)
        std::fs::write(dir.join("new.txt"), "x\ny\nz\n").unwrap();
        sh(&dir, &["add", "new.txt"]);
        let raw = git_diff_bytes(repo, true, "new.txt").unwrap();
        let hdr = parse_diff(&raw).hunks[0].header.clone();
        apply_hunk_blocking(repo, "new.txt", "unstage", 0, &hdr, Some(vec![1])).unwrap();
        assert_eq!(sh(&dir, &["show", ":new.txt"]), "x\nz\n");

        // 削除ファイルの部分ステージ (-b だけステージ)
        std::fs::remove_file(dir.join("del.txt")).unwrap();
        let raw = git_diff_bytes(repo, false, "del.txt").unwrap();
        let hdr = parse_diff(&raw).hunks[0].header.clone();
        apply_hunk_blocking(repo, "del.txt", "stage", 0, &hdr, Some(vec![1])).unwrap();
        assert_eq!(sh(&dir, &["show", ":del.txt"]), "a\nc\n");

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sh(dir: &std::path::Path, args: &[&str]) -> String {
        let o = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).to_string()
    }

    /// "[ab].md" の hunk 操作に、ワイルドカードとして一致する "a.md" の差分が混ざらないこと
    #[test]
    fn bracket_file_name_hunk_is_literal() {
        let dir = std::env::temp_dir().join(format!("sidegit_hunk_lit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("[ab].md"), "x\n").unwrap();
        std::fs::write(dir.join("a.md"), "y\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-qm", "init"]);
        std::fs::write(dir.join("[ab].md"), "X\n").unwrap();
        std::fs::write(dir.join("a.md"), "Y\n").unwrap();
        let repo = dir.to_str().unwrap();
        let raw = git_diff_bytes(repo, false, "[ab].md").unwrap();
        let p = parse_diff(&raw);
        assert_eq!(p.hunks.len(), 1);
        assert_eq!(p.hunks[0].lines.len(), 2);
        apply_hunk_blocking(repo, "[ab].md", "stage", 0, &p.hunks[0].header.clone(), None).unwrap();
        assert_eq!(sh(&dir, &["diff", "--cached", "--name-only"]).trim(), "[ab].md");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn end_to_end_stage_unstage_discard() {
        let dir = std::env::temp_dir().join(format!("sidegit_hunk_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("f.txt"), "a\nb\nc\nd\ne\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-qm", "init"]);
        std::fs::write(dir.join("f.txt"), "a\nB\nX\nc\nd\ne\n").unwrap();
        let repo = dir.to_str().unwrap();
        let raw = git_diff_bytes(repo, false, "f.txt").unwrap();
        let hdr = parse_diff(&raw).hunks[0].header.clone();
        // lines: 0 ' a', 1 '-b', 2 '+B', 3 '+X', 4 ' c' ... stage only '+X'
        apply_hunk_blocking(repo, "f.txt", "stage", 0, &hdr, Some(vec![3])).unwrap();
        assert_eq!(sh(&dir, &["show", ":f.txt"]), "a\nb\nX\nc\nd\ne\n");
        // unstage it again
        let raw = git_diff_bytes(repo, true, "f.txt").unwrap();
        let hdr = parse_diff(&raw).hunks[0].header.clone();
        apply_hunk_blocking(repo, "f.txt", "unstage", 0, &hdr, None).unwrap();
        assert_eq!(sh(&dir, &["show", ":f.txt"]), "a\nb\nc\nd\ne\n");
        // discard only '+B' (and keep '-b' deletion)
        let raw = git_diff_bytes(repo, false, "f.txt").unwrap();
        let hdr = parse_diff(&raw).hunks[0].header.clone();
        apply_hunk_blocking(repo, "f.txt", "discard", 0, &hdr, Some(vec![2])).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("f.txt")).unwrap().replace("\r\n", "\n"), "a\nX\nc\nd\ne\n");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
