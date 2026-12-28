# SideGit

English · [日本語](README-ja.md) · [Download for Windows](https://github.com/yt3trees/sidegit/releases/latest)

SideGit is a compact Git client for Windows. Keep the 368 px window beside your editor, click a changed file to open its diff, and press `Esc` to get your workspace back.

[![Watch the one-minute SideGit demo](video/SideGit.jpg)](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit.mp4)

[Watch the demo](video/SideGit.mp4) · 60 seconds · The demo uses English labels. The desktop app currently uses Japanese.

## Get started

1. On Windows 10 or 11, make sure Git is on your `PATH` and the WebView2 Runtime is installed.
2. Download `sidegit.exe` from [Releases](https://github.com/yt3trees/sidegit/releases/latest) and run it. No installer is required.
3. Open a local Git repository. Save a file in your editor and click it in SideGit to review the changes in `Unified` or `Split` view.
4. Click `+` to stage a file, enter a message, and press `Ctrl+Enter` to commit.

To try the interface with sample data, open [ui/index.html](ui/index.html) in a browser from a local checkout.

## Review your work

- **History** — Press `Ctrl+L` to open the branch graph. Compare a commit with your working tree, or Ctrl-click a second commit to compare two revisions.
- **Map** — Find pull requests that need your review, check build results, and catch up on commits since your last visit. PRs are supported on GitHub.com and Azure DevOps.
- **Worktrees** — Inspect changes on other branches without switching your checkout. SideGit flags files edited in multiple worktrees and highlights nearby edits. These are hints, not confirmed conflicts.

## Optional AI commit messages

Sign in to Claude Code with a Pro or Max account using `claude auth login`. Stage your changes, click the sparkle icon, and choose a language. Review the draft before committing. With multiple files staged, you can also request a plan for separate commits.

**Check for secrets before generating.** SideGit sends Claude the staged diff (summarized above 64 KiB), branch name, prefix, and instructions. History adds the last ten commit subjects. Split suggestions include all staged paths.

## Build from source

Install the Visual Studio C++ desktop build tools and [Rust](https://rustup.rs/). Run these commands from the repository root.

```powershell
cargo install tauri-cli --version "^2"
cargo tauri dev
cargo tauri build
```

The portable executable is `src-tauri/target/release/sidegit.exe`. For update channels and release signing, see the [update guide](docs/auto-update.md) (Japanese).
