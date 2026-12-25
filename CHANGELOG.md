# Changelog

## [Unreleased][unreleased]

- Security
  - Show escape sequences in reviewed text instead of sending them to the terminal
  - Prefer a local path to a project address of the same shape, and require a
    scheme or a `gitlab` host name in GitLab addresses other than issue links
- Performance
  - Open and edit large diffs, long files and growing logs without delays
  - Read a commit with fewer git calls and skip the content of huge new files
  - Start faster with the Node.js compile cache, on Node.js 22 and newer
- Review
  - Fix lost changes, CRLF line endings and unusual file names in diffs
  - Keep staged content when an unstaged binary is reverted
  - Hide reverted changes only after git succeeds
  - Keep the tasks that follow a code fence in a comment
  - Paint tabs as spaces, also in copied text
- History
  - Reword the chosen commit and keep merges when commits are edited
- Input
  - Insert pasted text as text, ignore unknown keys and accept emoji
  - Apply the context menu to the clicked task
- Agents and npm
  - Run npm and agents in the opened package and worktree
  - Keep agent logs of other reslop sessions
  - End agents when reslop exits, also those that ignore the request
- Keep the session open when a reload fails
- Keep watching after directory deletes and atomic saves, and watch lock files
- Show deeply nested code plain instead of failing
- Stop reading run records from `.log/.runs/`, they are kept in `.log/`
- Use `RESLOP_BIN_DIR` in the shell files that `npm run enable` writes

## [0.3.6][] - 2026-11-14

- Support a dashboard that visualizes projects in a git monorepo
- Plans and tasks
  - Structured tasks with priority, fields, and checks
  - Improve plan editor functionality and UI, and fix bugs
  - Import issues as structured tasks
  - Group plan tasks into commits with ctrl+g
  - Mark lines and blocks with tasks in diff and file views
  - Write code proposals as the `do` field of block tasks
  - Improve solve so it converts a bug into a plan
  - Fix merging plans where several tasks share an ID
- Editors
  - Improve single-line and multi-line editors UX and hotkeys
  - Read printable keys sent as kitty CSI u
  - Support editing a file while it changes on disk, and merge the edits
- Review
  - Resolve text conflicts from review views
  - Fix the file view so each block of a shared hunk is painted once
- Show a finished run when its watch event is dropped
- Preserve branch fields when reading Git summaries
- Windows and macOS
  - Fix agent lookup on Windows and macOS
  - Preserve Unicode when copying on Windows
  - Normalize CRLF in untracked diff rows
  - Strip mixed-separator paths on Windows
- Print the version with `-v`
- Show the reslop version in the header
- Sync `package-lock.json` and `package.json` git operations
- Update dependencies to fix a minimatch vulnerability

## [0.3.5][] - 2026-10-28

- Rework the files screen into a folder tree and file panels
- Multiselect in all screens: support ranges, mouse, grouped actions; ctrl+a
- Squash selected commits into one and reword the message
- Batch-delete commits and branches
- Update selected commit timestamps with `u`
- Edit a commit with ctrl+e and set the current date
- Show a scroller in lists and tables on all screens
- Fix the author date in the commit list so it matches relative age

## [0.3.4][] - 2026-10-19

- Rework the agents screen: a table of agent, model, effort, fast, context, and plan beside the sessions, with the hotkeys marked in the table and an install button
- Start an agent on a task typed in the text box of the agents screen
- Ask the installed agents for their models and sign-in status at startup, the default one first and a few at a time, and show `loading…` until an agent has answered
- Show on the agents screen whether the selected agent is signed in, and propose to sign in or out with `l` or the button
- Restore the last selected agent from `.reslop` when reopening reslop
- Show effort, context size, and fast mode on the agents screen only where the agent and model have them, put the status and progress of the plan in one row, and leave one spacer before the sessions
- Improve agent progress on the dashboard and agents screen
- Put plan items with the same `F<number>` into one commit
- Walk diffs in the order of the file list and of lines in each file
- Autoresolve rebase conflicts
- Show saved test runs in the styled report on the run screen
- Tell agents in review instructions to run process tests through `reslop t`
- Preserve structured issue tasks when editing
- Use `Enter` for a new line in the tasks editor; keep the task editor open on `Ctrl+Enter` and `Shift+Enter`
- Quit on a single `Esc` press
- Reserve `Ctrl+C` for copying text instead of exit
- Select all text in editors with `Ctrl+A`
- Copy and cut the character under the caret after a Shift-arrows selection
- Ask the terminal to report Shift+Enter and Ctrl+Enter, so they add a line
- Optimize the library and unit tests

## [0.3.3][] - 2026-10-16

- Add Junie by JetBrains support
- Add GitHub Copilot support
- Add Pi coding agent support with its ACP adapter
- Add Kiro by AWS support, installed with its vendor script
- Add Cline support
- Add Windsurf support through Devin CLI, its current agent
- Add Kilo Code support
- Show agents in two columns on the dashboard, without models

## [0.3.2][] - 2026-10-15

- Communicate with agents over the Agent Client Protocol instead of CLI
- List models from the agent session, with effort, context, and fast mode
- Answer agent permission requests
- Install a missing agent and its ACP adapter
- Add Google Antigravity support
- Start a new agent session or continue the selected one
- Show a plan heading or task as the session caption
- Support git worktrees on the branches screen
- Added pop-up menus on tables and UI controls
- Add new hotkeys for better UX
- Improve command and agent background runners

## [0.3.1][] - 2026-10-13

- Allow agents to write to `.git` and to run git
- Add a default URL for importing tasks in the UI
- Implement continuing a session for supported agents
- Fix the scroller in the agent sessions list
- Multiple fixes for background agents and the command runner
- Sync the lockfile when a `package.json` change is staged
- Update agent instructions to make commits
- Support Ctrl+Backspace word deletion in editors
- Support Shift-cursor selection in the tasks editor

## [0.3.0][] - 2026-10-12

- Execute review results and the plan in CLI agents
- Detect available agents and choose a model, effort, and context for each
- Show agent execution, progress, sessions, and history in the TUI
- Import GitHub and GitLab issues into tasks
- Run tests in the background
- Codebase refactoring and optimization for simplicity and performance
- Async repository reads and writes
- Startup and diff rendering optimizations
- Rename `.review` to `.plan`
- Reorganize `.reslop` settings into sections
- Dashboard and run panel improvements
- Optional line numbers in diff and file views (ctrl+l)

## [0.2.7][] - 2026-10-03

- Add a tiling view for a multi-repository environment
- Improve navigation and hotkeys
- Add an npm and dependencies screen
- Rework tasks: regroup them into feature, bug, debt, research, and security
- Show task progress
- Search file paths in the files and diff screens

## [0.2.6][] - 2026-10-02

- Add a live dashboard as the start screen
- Compact related failure contexts in test runner logs
- Save the raw command output beside the reduced log
- Improve test result rendering
- Update the dashboard from file system events, without timers
- Record `reslop t` runs under `.log/.runs/` and show progress on the dashboard
- Implement tasks screen: backlog, issues, bugs, features

## [0.2.5][] - 2026-09-30

- Remove UI and filesystem polling timers, refresh on events
- Refresh the commits list when HEAD changes outside reslop
- Update stage/unstage immediately, git/npm in the background
- Add editor hotkeys Ctrl+X, Ctrl+C, and Ctrl+V
- Improve diff calculation
- Improve npm command and test edit/run
- Refactor internals: simplify and add classes
- Hotkey `i` adds paths to the ignore lists: `.gitignore` and `.npmignore`
- Rename TODO to tasks and improve TUI/TUX

## [0.2.4][] - 2026-09-28

- Add AI instructions to run `npm t` or `reslop t -- node --test`
- Clean up old logs (older than 5 days)
- Rename TODO list to Project Backlog and Issues
- Word wrap in view and horizontal scrolling in edit mode
- Return to uncommitted changes when viewing history in read-only mode
- Improve TUI/TUX for commits and npm commands
- Remove circular dependencies between Git modules
- Unify list rendering and keyboard navigation
- Simplify dependency transformations and remove redundant wrappers

## [0.2.3][] - 2026-09-27

- Add brief and full commit lists, toggled with `v`
- Select a commit from the list to view its diff
- Edit a multi-line commit message
- Propose removing unused dependencies only for libraries that export code
- Improve TUI/TUX, multiple small fixes
- Implement npm command runner with termination and re-run
- Filter test output to reduce AI costs: `npm t` and other scripts
- Save script logs under `.log/`
- Group similar problems in test and other output

## [0.2.1][] - 2026-09-23

- Type a new commit message at the top of the list
- Improve `fixup!` functions: create and apply
- Reword the selected commit message with `r`
- Add light theme: `-light` option and `l` hotkey to switch
- Support checkbox state in TODOs, and a UI for changing that state
- Reload the file list when leaving todos, branches, or commits
- Let agents run `editing` reviews and leave `done` files unchanged
- Skip npm audit and outdated unless package files changed
- Sync and merge TODOs with the file instead of overwriting it

## [0.2.0][] - 2026-09-22

- Add a full-size file editor
- Optimize codebase and reorganize code structure
- Add pull and push on the commits list screen
- Fix disk watcher startup on macOS
- Fix Windows temp-path comparison and same-size file reload polling

## [0.1.9][] - 2026-09-19

- Remove `r` reload hotkey and hint; auto-reload covers disk changes
- Improve branch list TUI/TUX
- Right-align the time column in the branch list
- Refresh the branch list after push, pull, and rebase
- Keep diff viewer order when staging or unstaging a block
- Add a commits list screen with commit operations
- Show staged/total rather than staged/unstaged in the file list
- Show right-aligned file ages in the file list
- Sort the file list by path from the repo root
- Update file-list hotkeys and hints
- Fix dependency updates, lockfiles, and audit

## [0.1.8][] - 2026-09-17

- Simplify session controllers, input dispatch, and loading orchestration
- Enforce structural limits and session dependency direction on library files
- Show staged/unstaged +/- and staged/remaining totals in status line
- Jump by word with Ctrl+Left/Right in all text editors
- Support PgUp, PgDn, Home, and End in lists and multiline editors
- Support mouse clicks on submenu and confirmation choices on the hint line
- Fix wrapped TODO text; keep up/down navigation inside a multiline todo
- Fix identifier diffs so whole words are compared, not just letters
- Keep reslop open when a local repo has no unstaged changes
- Fix invisible cursor movement in scrolling diffs
- Auto-reload worktree on disk changes, keeping the current UI state
- Fix disk watch paths on Windows
- Set the git push upstream to `origin <branch>` when it is missing
- Save in-place diff edits to the reviewed file

## [0.1.7][] - 2026-09-16

- Make TODOs repo-wide, not per file
- Improve TODO screen and files screen TUI/TUX including hotkeys
- Implement branch rebase and drop
- Improve branch screen TUI/TUX
- Fix the TODO autosave bug that duplicated todos

## [0.1.6][] - 2026-09-15

- Auto-update patch and minor versions; ask y/n for each new major
- List branches, create a new branch, and support git pull and git push
- Show TUI progress for long background operations
- Fix Windows spawn EINVAL when running `npm.cmd`
- Highlight Dart diffs; refactor syntax highlighting
- Multiple TUI/TUX improvements and fixes

## [0.1.5][] - 2026-09-14

- Added `r` to reload diffs from disk
- Added `e` to edit added lines in place
- Added `d` on quit to discard a new review file
- Added `c` to commit, amend, or fixup staged changes
- Reassign hotkeys to free needed keys for new operations

## [0.1.4][] - 2026-09-13

- Support a GitLab MR by URL and import review comments
- Support Windows: npm.cmd, clip, terminal resize, installer
- Added `-r` read-only mode that blocks stage, unstage, revert, npm
- Fixed `npm test` so it finds tests on Windows, macOS, and Node 18
- Added Testing CI on Linux, macOS, and Windows

## [0.1.3][] - 2026-09-12

- Showed added/removed and staged/total counts in the file list
- Highlighted JSX and TSX syntax
- Added vim-style j/k navigation and Ctrl scrolling
- Improved TUI/UX with background git and npm checks to avoid a freeze

## [0.1.2][] - 2026-09-11

- Review each dependency once across package.json and package-lock
- Mark unused npm dependencies that are not imported or used
- Propose unused dependency removals and run npm uninstall
- Mark dependency review items and show npm audit findings
- Show npm outdated and npm audit updates as proposed diffs
- Propose a lockfile version bump for transitive dependencies

## [0.1.1][] - 2026-09-10

- Open a GitHub pull request by URL and review its diff
- Import GitHub pull request review comments into the local review
- Improve TUI navigation and hotkeys
- CLI simplification and optimisation
- Fix diff highlighting for snake_case identifier changes
- Updated package metadata and README

## [0.1.0][] - 2026-09-07

- Interactive review of uncommitted git diffs with stage, unstage, revert
- Feedback and todos that produce a repair plan for an agent
- Intra-line highlighting in unified, mixed, and side-by-side layouts

[unreleased]: https://github.com/tshemsedinov/reslop/compare/v0.3.6...HEAD
[0.3.6]: https://github.com/tshemsedinov/reslop/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/tshemsedinov/reslop/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/tshemsedinov/reslop/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/tshemsedinov/reslop/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/tshemsedinov/reslop/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/tshemsedinov/reslop/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/tshemsedinov/reslop/compare/v0.2.7...v0.3.0
[0.2.7]: https://github.com/tshemsedinov/reslop/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/tshemsedinov/reslop/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/tshemsedinov/reslop/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/tshemsedinov/reslop/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/tshemsedinov/reslop/compare/v0.2.1...v0.2.3
[0.2.1]: https://github.com/tshemsedinov/reslop/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/tshemsedinov/reslop/compare/v0.1.9...v0.2.0
[0.1.9]: https://github.com/tshemsedinov/reslop/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/tshemsedinov/reslop/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/tshemsedinov/reslop/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/tshemsedinov/reslop/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/tshemsedinov/reslop/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/tshemsedinov/reslop/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/tshemsedinov/reslop/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tshemsedinov/reslop/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/tshemsedinov/reslop/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/tshemsedinov/reslop/releases/tag/v0.1.0
