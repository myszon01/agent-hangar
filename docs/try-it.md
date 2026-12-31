# Try Agent Hangar on your own machine

This checklist is for trying the **step 5** build: the dashboard with **Claude Code**, its terminal, and the
attention inbox. Codex, OpenCode and pi, project-group editing, the command palette, settings and `doctor` come in
later steps. Anything below that doesn't work yet says so.

Each section says what you should see, and what to do if you don't.

## 1. Before you start

1. **Operating system**: macOS, Linux, or Windows 10 1809 or newer. On Windows, Claude Code runs its hooks through
   Git Bash, so you need [Git for Windows](https://git-scm.com/download/win). Windows hooks have not yet been tried
   with a real Claude Code login: see section 7.
2. **Node.js 24 or newer**. Check with:

   ```
   node --version
   ```

   You should see `v24` or higher. If not, install Node 24 LTS from <https://nodejs.org>.
3. **Claude Code**, installed and logged in. Check with:

   ```
   claude --version
   ```

   If the command isn't found, install Claude Code and log in once in a normal terminal first.
4. **Time**: about 15 minutes.

## 2. Install (nothing is published to npm)

Pick **one** of these.

**A. From the repository** (you need git):

```
git clone https://github.com/myszon01/agent-hangar.git
cd agent-hangar
npm ci
npm run build
npm link
```

`npm link` puts an `agent-hangar` command on your PATH. On Windows, run these in PowerShell or Command Prompt;
they are the same commands.

**B. From the pull request's CI build**: open the PR's **Checks** tab, choose the **CI** run, download the
`agent-hangar-tarball` artifact and unzip it. Then:

```
npm install -g ./agent-hangar-0.0.0.tgz
```

(On Windows: `npm install -g .\agent-hangar-0.0.0.tgz`.)

**Check it worked**:

```
agent-hangar --version
```

You should see `0.0.0`. If the command isn't found, close and reopen your terminal. With option A, run
`npm link` again from the `agent-hangar` folder.

## 3. Make a throwaway folder

Use an **empty folder made only for this**, never a real project. Claude Code will be allowed to create files in
it.

- macOS / Linux: `mkdir ~/hangar-trial`
- Windows: `mkdir %USERPROFILE%\hangar-trial`

Remember its full path, for example `/Users/you/hangar-trial` or `C:\Users\you\hangar-trial`.

## 4. The test run

1. **Start Hangar**:

   ```
   agent-hangar start
   ```

   You should see `Agent Hangar is running at http://127.0.0.1:4317/`, and a browser tab should open on the
   dashboard. Leave this terminal open: Hangar logs here.
   *If no browser opens* (common with Snap or Flatpak browsers on Linux): in a second terminal run
   `agent-hangar open --print` and open the printed link within 60 seconds.
   *If port 4317 is taken*: `agent-hangar start --port 4400`.
2. **Launch Claude Code**: click **New session**, paste the throwaway folder's full path into **Folder**, type a
   name like `trial`, and click **Start**. You should see Claude Code start in the terminal pane, and the session
   in the left sidebar. It shows **Idle** once Claude Code is ready (that is its first hook arriving).
   *If it says the folder is refused*: use the full path, not `~`. On Windows, use a drive path such as
   `C:\...`, not a network share.
   *If the status stays Unknown*: the hooks aren't reaching Hangar. Keep going, and mention it in your report.
3. **Ask for something that needs permission**: click the terminal and type
   `Create a file called hello.txt containing hi`, then Enter. When Claude Code asks for permission, you should
   see within a second or two:
   - the session shows **Needs you** (amber) in the sidebar;
   - an item in the **Inbox** on the right: "Claude needs your permission…".
4. **Approve it in the terminal**: answer Claude Code's own prompt in the terminal pane, choosing yes. Claude
   Code carries on and creates the file. When its turn ends, the item leaves the Inbox and **Ready for review**
   shows "Claude Code finished its turn". Click **Done**, or click the session in the sidebar.
   *Not yet*: approving or denying from the Inbox itself. In this build you answer in the terminal; the Inbox
   only tells you that something is waiting. **Dismiss** removes an item without answering it.
5. **Deny one**: ask `Delete hello.txt`. When the permission prompt appears, choose no in the terminal. You should
   see the Inbox item appear, then clear when the turn ends.
6. **Close and reopen the tab**: close the dashboard tab, then run `agent-hangar open` in a second terminal. You
   should see the same session, still running. Click it, and its terminal history is replayed. (Closing every dashboard tab
   signs you out on purpose: `agent-hangar open` signs you back in.)
7. **Stop it**: select the session and click **Stop**. It shows **Exited**. Click **Resume** to continue the same
   Claude Code conversation, or **Close & remove** to remove it.
8. **Stop Hangar**: press Ctrl+C in the first terminal, or run `agent-hangar stop`. Sessions you didn't stop keep
   running in the background, and `agent-hangar start` picks them up again.

## 5. What Hangar writes, and how to remove everything

Hangar writes only into its own folders:

| | macOS | Linux | Windows |
|---|---|---|---|
| State, logs, tokens | `~/Library/Application Support/agent-hangar` | `~/.local/state/agent-hangar` | `%LOCALAPPDATA%\agent-hangar` |
| Settings (not used yet) | same folder | `~/.config/agent-hangar` | `%APPDATA%\agent-hangar` |
| Runtime (sockets, launch pages) | inside the state folder | `$XDG_RUNTIME_DIR/agent-hangar` | inside the state folder |

Each Claude Code session gets its own settings file inside the state folder, passed with `--settings`. Hangar
does **not** change your `~/.claude` settings or your project. The only files in the trial folder are the ones
Claude Code made.

**To uninstall**:

1. In the dashboard, stop every session. Then run `agent-hangar stop`.
2. A background **session host** process may still be running (it is what keeps sessions alive). End it from
   Activity Monitor or Task Manager, or with `ps aux | grep "agent-hangar"` and `kill <pid>` on macOS or Linux.
   (A `stop --all` command comes later.)
3. Remove the command: `npm unlink -g agent-hangar` (option A) or `npm uninstall -g agent-hangar` (option B).
4. Delete the folders in the table above, the trial folder, and the cloned `agent-hangar` folder (option A).

## 6. Reporting a problem

Please include:

- what you did, what you expected, and what you saw;
- `agent-hangar --version`, your OS and version, `node --version` and `claude --version`;
- the coordinator's output from the terminal where you ran `agent-hangar start`;
- the session host log: `logs/host-v1.log` in the state folder (table above).

**Before you send logs, read them** and replace your username, home folder, machine name and any project paths
with placeholders. Logs never contain tokens, but they can contain paths. (`agent-hangar doctor`, which will
collect this for you, comes in step 10.)

## 7. Known gaps in this build

- Only Claude Code. Others arrive in step 7.
- You answer permission prompts in the terminal, not in the Inbox (deciding from Hangar is planned for v0.2).
- Not yet: renaming sessions or moving them between groups in the UI, the command palette, settings and themes.
- If you restart Hangar and it comes up on a different port (for example with `--port`), sessions that kept
  running stop reporting to the inbox until you stop and resume them.
- On Windows, Claude Code's hooks have been tested only with recorded payloads, not with a live login. If the
  session stays **Unknown** on Windows, that is the likely cause; please report it. Paths containing `$` or a
  backtick are refused for now.

## Optional: recording real hook payloads

This is **separate** from the test above, and only needed if we ask for it. It records what Claude Code sends to
its hooks, so our tests can use real payloads. It follows the Founder's decision of 2026-12-30, under all five of
its conditions:

1. a throwaway Claude account used only for this, never your own or a company account;
2. an empty temporary folder and harmless prompts only ("say hi", "create hello.txt");
3. a scrubber that removes your username, home folder, machine name, paths, emails and all model text;
4. a CI check that rejects any recording that still contains such details;
5. recordings written only by the extract script, never edited by hand.

The capture script, the scrubber and the CI check aren't in this build yet. They come with the step that records,
and that PR will include the exact steps. Until then there is nothing to run here.
