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

**A warning you can ignore**: newer npm versions may say that the install scripts of
`@homebridge/node-pty-prebuilt-multiarch` (the terminal library) were skipped. That's fine: Hangar uses the prebuilt binaries that ship in the package, and
needs no install script.

**Not supported yet**: installing straight from a git URL (`npm install -g git+https://…`). It fails partway and can
leave a broken `agent-hangar` link behind (remove it with `npm uninstall -g agent-hangar`). Use A or B.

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
   *If port 4317 is taken* by another program, Hangar says so (`WARNING: port 4317 is in use by another
   program…`) and listens on a different port; the address it prints is the one to use. Sessions follow it.
   To pick the port yourself: `agent-hangar start --port 4400`.
2. **Launch Claude Code**: click **New session**, type the throwaway folder's path into **Folder** (the full path,
   or `~/hangar-trial`), type a name like `trial`, and click **Start session** (Esc cancels). You should see Claude Code start in the terminal pane, and the session
   in the left sidebar. It shows **Idle** once Claude Code is ready (that is its first hook arriving).
   *If it says the folder is refused*: check the path exists. On Windows, use a drive path such as `C:\...`, not a
   network share.
   *If it says* **Status unknown: no Hangar hooks heard from this agent**: the hooks aren't
   reaching Hangar. The terminal still works; keep going, and mention it in your report.
3. **Ask for something that needs permission**: click the terminal and type
   `Create a file called hello.txt containing hi`, then Enter. When Claude Code asks for permission, you should
   see within a second or two:
   - the session shows **◆ Needs you** (amber) in the sidebar;
   - an item in the **Inbox** on the right: "Claude needs your permission…".
4. **Approve it in the terminal**: answer Claude Code's own prompt in the terminal pane, choosing yes. Claude
   Code carries on and creates the file. When its turn ends, the item leaves the Inbox and **Ready for review**
   shows "Claude Code finished its turn". Click **Review**, or click the running session in the sidebar.
   *Not yet*: approving or denying from the Inbox itself. In this build you answer in the terminal; the Inbox
   only tells you that something is waiting. **Dismiss** removes an item without answering it (the session then
   shows **○ Idle**: Claude Code is still waiting in the terminal).
   *Keyboard*: while the terminal has focus, every key goes to Claude Code, Tab and Esc included. Press **F6** to
   leave the terminal (focus moves to **Stop**); **Shift+F6** goes to the sidebar.
5. **Deny one**: ask `Delete hello.txt`. When the permission prompt appears, choose no in the terminal. You should
   see the Inbox item appear, then clear when the turn ends.
6. **Close and reopen the tab**: close the dashboard tab, then run `agent-hangar open` in a second terminal. You
   should see the same session, still running and still selected, with its terminal history replayed. For your
   safety Hangar keeps your sign-in only in the open tab, so **a reload or a new tab says "This tab is not signed
   in"**: run `agent-hangar open` again (or paste an `agent-hangar open --print` link into that tab). The selection
   is kept per browser and address: if `agent-hangar open` opens a different browser (or profile) than the one you
   used, or Hangar is on another port, you see **Select a session** and pick it again.
7. **Stop it**: select the session and click **Stop**. It shows **■ Exited**, with "This session has ended… Its
   last output, as Hangar kept it, is below." Hangar keeps the last 64 KiB of output when a session ends (in
   `sessions/<id>/last-output.json`, see section 5), so it is still there after a reload or after selecting
   another session and coming back, and for a session that crashed. You can't type into it. Click **Resume** to continue the same Claude Code conversation, or **Close & remove** and then
   **Remove** to remove it with its inbox items.
8. **Restart Hangar under a running session** (reconnect): start a new session, click its terminal and type a
   few characters. In the first terminal press Ctrl+C (or run `agent-hangar stop` in another). You should see:
   - the banner **Lost connection to Hangar**, and over the terminal **Reconnecting in 2s… Agents keep running.
     What you type now is not sent.** (counting down to the next try; just **Reconnecting…** while it tries) and a **Retry now** button.
     Type something: the overlay adds "Some keystrokes were not sent; type them again once connected". Hangar
     never sends keystrokes later; check the agent didn't get them;
   - run `agent-hangar start` again within a minute: within about 10 seconds (at once with **Retry now**) the
     banner and the overlay go away, the status says **Connected**, and the terminal carries on where it was, without repeating its earlier
     output. Typing works again. Don't reload the tab for this step: a reload signs it out (step 6).

   The session kept running while Hangar was stopped. The tab retries quickly at first, then every 10 seconds at
   most; when the computer comes back online or the tab is shown again, it tries at once.
9. **Stop Hangar**: press Ctrl+C in the first terminal (or close it), or run `agent-hangar stop`. An open
   dashboard tab then says **Lost connection to Hangar**. It reconnects by itself if Hangar comes back at the same
   address and you haven't reloaded it. After a reload, or if Hangar restarted on another port, run
   `agent-hangar open`. A tab never sends its sign-in to a program that can't prove it is Hangar; if its sign-in no
   longer works (Hangar restarted elsewhere, or something else answers), it says so and signs out. When Hangar starts on another port, it signs out every tab of the old
   one. Sessions you didn't stop keep running in the background, and `agent-hangar start` picks them up again.

## 5. What Hangar writes, and how to remove everything

Hangar writes only into its own folders:

| | macOS | Linux | Windows |
|---|---|---|---|
| State, logs, tokens | `~/Library/Application Support/agent-hangar` | `~/.local/state/agent-hangar` | `%LOCALAPPDATA%\agent-hangar` |
| Settings (`settings.json`, optional) | same folder | `~/.config/agent-hangar` | `%APPDATA%\agent-hangar` |
| Runtime (sockets, launch pages) | inside the state folder | `$XDG_RUNTIME_DIR/agent-hangar`, or `run` in the state folder when `XDG_RUNTIME_DIR` is unset | inside the state folder |

The state folder also holds `versions/`: a copy of the program (including its terminal library) for
each version you have run, so an upgrade never breaks a running session. Old copies are removed once nothing uses
them.

Each Claude Code session gets its own folder, `sessions/<id>`, inside the state folder: a settings file passed
to Claude Code with `--settings`, and, once the session ends, `last-output.json` with its last output. Hangar
does **not** change your `~/.claude` settings or your project. The only files in the trial folder are the ones
Claude Code made.

**To uninstall**:

1. In the dashboard, stop every session. Then run `agent-hangar stop`.
2. A background **session host** process may still be running (it is what keeps sessions alive). End it from
   Activity Monitor or Task Manager (a **node** process), or on macOS or Linux:

   ```sh
   pgrep -f "host/entry.js --state"
   ```

   It prints the host's process id (pid), or nothing if no host is running. To check that it is the host,
   `ps -p <pid> -o args=` shows its command line (it contains `agent-hangar` and `host/entry.js --state`). Then
   end it with `kill <pid>`, using the number it printed. (A `stop --all` command comes later.)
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
- After a session ends you see its last 64 KiB of output; a full log and **Open full log** come in step 8. If the
  session host itself stopped (a crash, or the computer restarted), the session shows as lost and its output is
  gone.
- Each running session keeps the last 2 MiB of output for a tab that reconnects or reloads. Past that, a strip
  above the terminal says earlier output is no longer available, and Hangar asks the program to redraw its
  screen.
- Every command has `--help`. `agent-hangar status` and `doctor` aren't in this build (step 10).
- On Windows, Claude Code's hooks have been tested only with recorded payloads, not with a live login. If the
  session shows **Status unknown: no Hangar hooks heard from this agent** on Windows, that is the likely cause; please report it. Paths containing `$` or a
  backtick are refused for now.

## Optional: what a reconnecting tab sees once old output is gone

To try this without filling 2 MiB, make the buffer small: put `{"ringBufferBytes": 65536}` in `settings.json` in
the settings folder (section 5; create the folder if it doesn't exist), stop every session and the session host
(section 5, uninstall steps 1 and 2), then `agent-hangar start` and start a session.

1. **Normal screen**: in Claude Code, type `!seq 1 30000` and Enter (about 170 KiB of numbers). Reload the tab
   and run `agent-hangar open`. You should see a strip above the terminal: **Earlier output is no longer
   available: this shows the most recent output Hangar keeps.** with **Dismiss**. The terminal shows Claude Code
   as it was, with the last numbers in its scrollback (scroll up) but not the first ones. The strip stays until you
   dismiss it or select another session.
2. **Ended session**: type `/exit` (or click **Stop**), reload the tab and run `agent-hangar open`, then select
   the session. Its last 64 KiB of output is shown, with the same strip.

Delete `settings.json` afterwards (it takes effect on the next host start).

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
