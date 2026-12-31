# SideGit

English · [日本語](README-ja.md) · [Download for Windows & macOS](https://github.com/yt3trees/sidegit/releases/latest)

SideGit is a compact Git client for Windows and macOS that sits beside your editor. Click a changed file to open its diff. Press `Esc` to close it.

[![Watch the 60-second SideGit demo](video/SideGit.jpg)](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit.mp4)

The demo uses sample data and English labels. The desktop app uses Japanese. [Watch the Japanese demo](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit-ja.mp4)

## Make your first commit

Requirements:

- Windows: Windows 10 or 11, Git on your `PATH`, and the WebView2 Runtime.
- macOS: macOS 12 or later (Universal binary for Apple Silicon and Intel) and Git on your `PATH`.

Install and launch:

- Windows: Run `sidegit.exe` from [Releases](https://github.com/yt3trees/sidegit/releases/latest). No installer is required.
- macOS: Download `SideGit-macos-universal.dmg` from [Releases](https://github.com/yt3trees/sidegit/releases/latest), open it, and drag `SideGit.app` to `Applications`. For personal builds without Apple notarization (ad-hoc signed), right-click `SideGit.app` and choose Open on first launch, or run `xattr -cr /Applications/SideGit.app`.

First steps:

1. Drag a local Git repository folder onto SideGit.
2. Click a changed file. Choose `Unified` for an inline diff or `Split` for a side-by-side view.
3. Click `+` beside each file you want to stage. Enter a commit message and press `Ctrl+Enter` (`Cmd+Enter` on macOS).

To explore with sample data, open [ui/index.html](ui/index.html) in a browser from a local checkout.

## Review changes

Press `Ctrl+L` (`Cmd+L` on macOS) to open the log. On macOS, use `Cmd` wherever `Ctrl` is listed below.

| Tab | What you can do |
| --- | --- |
| History (履歴) | Right-click a commit to compare it with your working tree. To compare two commits, select one and `Ctrl`-click (`Cmd`-click on macOS) the other. |
| Map (マップ) | See GitHub.com or Azure DevOps pull requests and checks. Click `確認済みにする` to mark current commits as seen. |
| Compare (比較) | Choose two branches to review the diff before merging. |

Open Worktrees in the main window to inspect other checkouts. SideGit flags nearby edits to the same file across worktrees as potential conflicts.

## Draft commit messages with Claude Code (optional)

Sign in with `claude auth login` using a Pro or Max account. Stage your changes, click the sparkle icon, and choose English or Japanese. Review the draft before committing.

Check for secrets before generating. SideGit sends Claude the staged diff, branch name, prefix, and instructions. For diffs over 64 KiB, it sends a summary with selected excerpts. Enabling history adds up to ten recent commit subjects. Requesting a split plan adds all staged file paths.

## Build from source

### Windows

Install the Visual Studio C++ desktop build tools and [Rust](https://rustup.rs/). Run these commands from the repository root.

```powershell
cargo install tauri-cli --version "^2"
cargo tauri build --no-bundle
```

The executable is `src-tauri/target/release/sidegit.exe`.

### macOS

Install the Xcode Command Line Tools and [Rust](https://rustup.rs/). Run these commands from the repository root.

```bash
xcode-select --install
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cargo install tauri-cli --version "^2"
cargo tauri build --target universal-apple-darwin
```

The outputs are written to `src-tauri/target/universal-apple-darwin/release/bundle/macos/SideGit.app` and `src-tauri/target/universal-apple-darwin/release/bundle/dmg/`.

Use `cargo tauri dev` for development. See the [update guide](docs/auto-update.md) (Japanese) for release channels, auto-update, and signing.
