# Try Agent Hangar on your own machine

This checklist is for trying the **v0.1** build: the dashboard with **Claude Code, Codex, OpenCode and pi**,
their terminals, the attention inbox, packs, account usage, and the `doctor` and `status` commands. Section 4
walks through Claude Code; section 4b does the same for the other three; section 4c runs all four with
stand-ins, without installing any agent. Anything below that doesn't work yet says so.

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
3. **At least one agent**, installed and logged in (or none, with the stand-ins of section 4c). Hangar was checked
   against these versions:

   | Agent | Check | Tested version |
   |---|---|---|
   | Claude Code | `claude --version` | 2.1.358 |
   | Codex | `codex --version` | 0.180.0 (`npm install -g @openai/codex@0.180.0`) |
   | OpenCode | `opencode --version` | 1.19.6 (`npm install -g opencode-ai@1.19.6`) |
   | pi | `pi --version` | 0.73.1 (`npm install -g @mariozechner/pi-coding-agent@0.73.1`) |

   If a command isn't found, install the agent and log in (or set up a provider) once in a normal terminal
   first. Other versions may work; say which one you used when you report.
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

To run it once without installing, give `npx` the tarball as a package: `npx --yes
--package=./agent-hangar-0.0.0.tgz agent-hangar doctor` (or `--package=file:/full/path/agent-hangar-0.0.0.tgz`).
Passing the tarball's path as the command itself (`npx /full/path/agent-hangar-0.0.0.tgz`) fails with
"Permission denied".

**Node.js older than 24**: npm only *warns* about package.json's `engines` and installs anyway. Every
`agent-hangar` command (except `--help` and `--version`) then stops at once with "Agent Hangar needs Node.js 24
or newer; this is v…", exit code 1.

**A warning you can ignore**: newer npm versions may say that the install scripts of
`@homebridge/node-pty-prebuilt-multiarch` (the terminal library) were skipped. That's fine: Hangar uses the prebuilt binaries that ship in the package, and
needs no install script.

**Not a supported route**: installing straight from a git URL (`npm install -g git+https://…`). npm fails with
"git dep preparation failed" and leaves a broken `agent-hangar` link behind. Clean up with:

```
npm uninstall -g agent-hangar
```

and check that `agent-hangar --version` now says the command isn't found. Then use A or B.

**Check it worked**:

```
agent-hangar --version
```

You should see `0.0.0`. If the command isn't found, close and reopen your terminal. With option A, run
`npm link` again from the `agent-hangar` folder.

Then check your machine:

```
agent-hangar doctor
```

Each line starts with `ok`, `warn` or `FAIL`, with what to do under each warn or FAIL. Each supported agent you
haven't installed is a `warn`, as long as at least one is installed; with **none** of them installed, `doctor`
adds "Agents: FAIL" and exits with 1, because Hangar has nothing to launch. "Packs: not released in this build"
is a `warn`. A `FAIL` needs fixing before you go on (for example no agent at all, a file where a Hangar folder
should be, or a terminal module that doesn't load). `doctor` changes nothing and goes to no network.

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
   - the session shows **◆ Needs you** (amber) in the sidebar, and the top bar **◆ 1 needs you**;
   - an item in the **Inbox** on the right: "Claude needs your permission…", with the file or command Claude Code
     is about to use (for a file, `Write · hello.txt · in <folder>`: relative to the folder when it is inside), and a **Why:** line saying how risky Hangar
     ranks it and why (from its own rules, never from what the agent says). A command is shown exactly, with any
     hidden character as `<U+XXXX>`. A shell command is never ranked as only writing locally: unless it is a
     plain read (`ls`, `cat`, `grep`, …; never git, which runs programs a repository's config names) or matches a destructive or network rule, **Why:** says "Runs a shell
     command; Hangar can't tell what it touches." If Claude Code made several tool calls at once, the item has only
     its message and says the risk is unknown: Hangar doesn't guess which call it is. A command longer than 2,000
     characters or 20 lines is shown cut, with "… cut short (N more characters)".
4. **Approve it in the terminal**: answer Claude Code's own prompt in the terminal pane, choosing yes. Claude
   Code carries on and creates the file. When its turn ends, the item leaves the Inbox and **Ready for review**
   shows "Claude Code finished its turn". Click **Review**, or click the running session in the sidebar.
   *Not yet*: approving or denying from the Inbox itself. In this build you answer in the terminal; the Inbox
   only tells you that something is waiting. **Dismiss** removes an item without answering it (the session then
   shows **○ Idle**: Claude Code is still waiting in the terminal).
   *Keyboard*: while the terminal has focus, every key goes to Claude Code, Tab and Esc included. Press **F6** to
   leave the terminal (focus moves to **Stop**); **Shift+F6** goes to the sidebar.
   *The inbox* (ask for two more permissions to have items to try this on):
   - **◆ N need you** in the top bar takes you to the inbox, on its first item. Hidden sessions count
     ("(1 hidden)"); snoozed items don't.
   - In the inbox, **]** and **[** move between items, **Enter** opens the session, **d** dismisses, **Esc** goes
     back to the terminal.
   - After **Dismiss** (or **d**) or **Review**, a note at the bottom of the inbox says so with **Undo**, for
     about 8 seconds: **Undo** brings the item back as it was.
   - **Snooze** › **15 minutes**, **1 hour** or **Until the next turn**: the item leaves the list and the top bar's
     count, and **1 snoozed** below the list shows it with **Unsnooze**. The session still says **Needs you**
     (Claude Code is still waiting). It comes back by itself at the time, or when a turn starts or ends.
   - With a short window and several items, an item that arrives out of view shows **1 new ↓** (or **↑**); it
     takes you there.
5. **Deny one**: ask `Delete hello.txt`. When the permission prompt appears, choose no in the terminal. You should
   see the Inbox item appear, then clear when the turn ends.
6. **Close and reopen the tab**: close the dashboard tab, then run `agent-hangar open` in a second terminal. You
   should see the same session, still running and still selected, with its terminal history replayed. For your
   safety Hangar keeps your sign-in only in the open tab, so **a reload or a new tab says "This tab is not signed
   in"**: run `agent-hangar open` again (or paste an `agent-hangar open --print` link into that tab). The selection
   is kept per browser and address: if `agent-hangar open` opens a different browser (or profile) than the one you
   used, or Hangar is on another port, you see **Select a session** and pick it again.
7. **Stop it**: select the session and click **Stop**. It shows **■ Exited**, with a card saying "This session
   has ended…" above its last output, as Hangar kept it. Hangar keeps the last 64 KiB of output when a session
   ends (in `sessions/<id>/last-output.json`, see section 5), so it is still there after a reload or after selecting
   another session and coming back, and for a session that crashed. You can't type into it. On the card:
   **Resume** continues the same Claude Code conversation; **Restart fresh** starts Claude Code again in the same
   folder with a new conversation; **Open full log** shows the last 256 KiB of output as plain text (Esc or
   **Close** hides it). **Close & remove** and then **Remove** removes the session with its inbox items.
   *Crashed*: start another session, then in another terminal find its Claude Code process (`pgrep -af claude` on
   Linux, `ps -ef | grep claude` on macOS) and `kill -9` it (Windows: end it in Task Manager; the card then shows its exit code). The card says **✕ The agent stopped unexpectedly (ended by SIGKILL)**, with a tip
   from Hangar that something outside the agent killed it.
   *While it runs*, the terminal's header shows its size (`120×32`), and the line below the terminal says
   **Typing on here** in the window that sets the size, or **Typing on in another window** in a second tab until
   you type there.
8. **Groups**: start a second session in another folder. In the sidebar, click **+ New group**, type `Focus` and
   press Enter. You should see an empty **Focus** group ("Drag a session here, or use its ⋯ menu"). Then:
   - drag a session onto **Focus**, or use its **⋯** › **Move to Focus**, or select it and press Alt+↓ or Alt+↑:
     it moves one group at a time and never into another folder's group. Clicking a session puts you in its
     terminal; Shift+F6 there comes back to its row, where Alt+↑/↓ work;
   - press F2 on **Focus** (or double-click it) to rename it; a name another group has is refused as you type;
   - click a group's head to collapse it: it keeps a summary such as "1 working". Reload and sign in again
     (`agent-hangar open`): it is still collapsed;
   - **⋯** › **Delete group…** on a group with sessions asks first; they go back to their folder's group and keep
     running;
   - in **New session**, **Group** puts the new session in a group, or makes a new one.
   - a session's **⋯** menu: **Rename…** (Enter saves, Esc keeps the old name), **Colour…** (a stripe on its row),
     **Hide from sidebar** (it keeps running; **Show 1 hidden session** at the bottom lists it dimmed, with
     **Show in sidebar**), and **Close & remove…**, which asks first with **Keep it** as the first choice.
   - in **New session**, type a folder: below it, a line says whether git has uncommitted work there ("Git: 1
     untracked file is not committed yet…"), that it isn't a repository, or that the folder isn't there. It only reads:
     nothing the repository configures (hooks, filters, fsmonitor) runs.
9. **Keys, the palette and focus mode**, with the keyboard only. The rule: while the terminal has focus, every
   key goes to the agent except **F6** (leave it, to the session's buttons) and **Shift+F6** (to its row in the
   sidebar). Everywhere else these work, unless you are typing in a field:

   | Keys | What it does |
   |---|---|
   | **Ctrl+K** (⌘K on a Mac) | The command palette |
   | **Alt+N** (Ctrl+N too where the browser passes it on) | New session |
   | **Alt+Z** | Focus mode: hide or show the sidebar and the inbox |
   | **?** | The keyboard shortcuts |
   | **F6** / **Shift+F6** | The next or previous pane: the sessions, the terminal, the inbox |
   | **Alt+↑** / **Alt+↓** | In the sidebar: move the session to the group above or below |
   | **]** / **[**, **Enter**, **d**, **Esc** | In the inbox: next, previous, open, dismiss, back to the terminal |
   | **Esc** | In a dialog: close it; focus goes back where it was |

   Your browser keeps **Ctrl+N** for a new window (Chrome never lets a page have it in a normal tab), so New
   session is **Alt+N**. Try:
   - click in a terminal and press Ctrl+K, Alt+N, Alt+Z and **?**: nothing opens, and the agent gets the keys
     (Ctrl+K in a shell cuts to the end of the line). Press **F6**: focus is on **Stop**;
   - **Ctrl+K**, type part of a session's name, **Enter**: you are in its terminal. **Ctrl+K**, a name, **Tab**: its
     actions. **Stop…** takes you to its **Stop** button and stops nothing; on an ended session **Close & remove…**
     shows the usual "Remove this session…?" with **Keep** (Esc keeps it too);
   - **Ctrl+K** and type `>`: every command with its shortcut. `>focus`, **Enter**: the sidebar and the inbox go,
     and a bar says "Focus mode" (with "◆ 1 needs you" when something waits). **Alt+Z** brings them back;
   - **?** lists every shortcut; **Esc** closes it, and focus is back where it was;
   - a held key acts only where you pressed it: in the palette, pick **Open** for a running session and hold
     **Enter** for a second. You land in its terminal and the agent gets no Enter (a held key in the terminal still
     repeats as usual). Holding Enter on **Close & remove** opens the question with **Keep** selected, and removes
     nothing; **Esc** there puts you back on **Close & remove**. Holding Enter on **Start session** (or pressing it
     twice) starts one session: the button says **Starting…** until it has;
   - with a screen reader (VoiceOver, NVDA): when a session starts waiting it says "<its name> needs you. 1 needs
     you.", at most every few seconds, and never what the agent wrote (the command or the prompt's text). With reduced motion turned on in your system, nothing animates and the
     terminal cursor doesn't blink.
10. **Restart Hangar under a running session** (reconnect): start a new session, click its terminal and type a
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
11. **Stop Hangar**: press Ctrl+C in the first terminal (or close it), or run `agent-hangar stop`. An open
   dashboard tab then says **Lost connection to Hangar**. It reconnects by itself if Hangar comes back at the same
   address and you haven't reloaded it. After a reload, or if Hangar restarted on another port, run
   `agent-hangar open`. A tab never sends its sign-in to a program that can't prove it is Hangar; if its sign-in no
   longer works (Hangar restarted elsewhere, or something else answers), it says so and signs out. When Hangar starts on another port, it signs out every tab of the old
   one. Sessions you didn't stop keep running in the background, and `agent-hangar start` picks them up again.

## 4b. Codex, OpenCode and pi

Same Hangar, same folder. Start Hangar (section 4, step 1) if it isn't running. Each agent has its own
**New session** run; the **Agent** list shows "(not found on PATH)" next to an agent Hangar can't find. Pick a
different trial folder per agent if you like; the same one is fine.

### Codex

1. **Launch**: click **New session**, choose **Codex** in **Agent**. You should see a note under it: "Hangar shows
   when Codex finishes a turn and when it asks for approval or a choice…". If your
   Codex `config.toml` sets its own `notify` program, a second note says Hangar's takes its place in sessions
   Hangar starts. Leave **Model** empty (or type one, e.g. `gpt-5-codex`), fill in **Folder**, and click
   **Start session**. You should see Codex start in the terminal, and the session shows **○ Idle** (Codex
   reports nothing until its first turn ends, so Hangar doesn't treat its quiet start as broken hooks).
2. **Ask for a change**: type `Create a file called hello.txt containing hi` and Enter. If Codex asks for
   approval, the **Inbox** shows Codex's own words for it (e.g. "Approval requested: …" or "Codex wants to edit
   hello.txt") and the session shows **Needs you**, even with its terminal closed. Hangar can't answer it for
   you: approve it in the terminal. The item stays until the turn ends, then leaves on its own. (If Codex had an
   overlay open in its own screen, it may skip the notification; the terminal still asks.)
3. **Turn finished**: when Codex finishes, **Ready for review** shows "Codex finished its turn" with Codex's last
   message under it, labelled "Agent's last message".
4. **Stop and resume**: click **Stop**, then **Resume**. You should see Codex continue the same conversation (it
   shows the earlier messages), and the session goes back to **○ Idle**: the previous run's review is accepted.
   A session stopped before its first turn finished can't be resumed: Hangar only learns the conversation's ID
   when a turn ends, and the session says "Nothing to resume: Codex hadn't finished a turn…". pi is the same
   before its first answer: it hasn't saved its session file yet, so there is no **Resume**, and the session says
   why.

### OpenCode

1. **Make OpenCode ask before running commands and editing files** (depending on your OpenCode settings it may
   not ask by default): stop Hangar (`agent-hangar stop`), then
   start it again with OpenCode's permission setting in the environment:
   - macOS / Linux: `OPENCODE_PERMISSION='{"bash":"ask","edit":"ask"}' agent-hangar start`
   - Windows PowerShell: `$env:OPENCODE_PERMISSION = '{"bash":"ask","edit":"ask"}'; agent-hangar start`
2. **Launch**: **New session**, **Agent** **OpenCode**. **Model** is optional and written `provider/model`, e.g.
   `anthropic/claude-sonnet-4-5`. A model without a `/` is refused with "OpenCode models are written
   provider/model…". Click **Start session**. If `OPENCODE_PURE` is set in your environment, the launcher warns
   that it turns off plugins: Hangar would see nothing, so unset it.
3. **Ask for a change**: type `Create a file called hello.txt containing hi`. When OpenCode asks, you should see
   **◆ Needs you** and an Inbox item "OpenCode asks to use edit" (or `bash`), with what it wants to do. Allow it
   in the terminal: the item leaves the Inbox.
4. **Turn finished**: **Ready for review** shows "OpenCode finished its turn".
5. **Stop and resume**: **Stop**, then **Resume**: OpenCode reopens the same session.

### pi

1. **Launch**: **New session**, **Agent** **pi**. **Model** is optional, e.g. `anthropic/claude-sonnet-4-5` (or
   with a thinking level, `anthropic/claude-sonnet-4-5:high`). Click **Start session**.
2. **Ask something**: type `Say hi` and Enter. You should see **Running** while pi answers, then **Ready for
   review** "pi finished its turn". pi itself never asks for permission, so there is no permission item. If you
   have the `pi-ask-user` extension, a question pi asks you shows in the Inbox until you answer it in the
   terminal.
3. **Stop and resume**: **Stop**, then **Resume**: pi reopens the same session file. A session stopped before pi's
   first answer can't be resumed ("pi saved nothing yet"): pi writes its session file only after it answers.

**Spend and the spend cap** (OpenCode and pi): the session's header shows what the agent reported, e.g.
"Spend: $0.01 as reported by pi", updated at the end of each turn. In **New session**, **Spend cap in US dollars**
takes e.g. `0.02`. After the turn that reaches it, the session stops by itself (you should see **Stopped at its
spend cap of $0.02. Raise the cap to resume, or Restart fresh to count from $0.** in the header, and in **Ready for
review** an item "Stopped at its spend cap: … as reported by pi" saying it may have gone over by up to one turn).
It stays capped: **Resume** is disabled, with the reason, until you enter a higher cap under **Raise the spend cap
to** (above what it has used, e.g. `0.05`); then it carries on against that cap. **Restart fresh (the cap counts
from $0)** starts a new conversation with the cap counting from $0. A **Stop** and **Resume** of your own never
refills it. The cap is a convenience, not a security
control: the figure is the agent's own. For Claude Code and Codex the field is disabled and says why; Codex's
spend is never shown in dollars. With the stand-ins (4c), each `stop` adds $0.0125, so a $0.02 cap stops the
session at the second turn. Claude Code's own figure shows once its status line has updated, as "$0.42: estimate
by Claude Code, since the last /clear": display only, never capped, and it goes down after `/clear`.

**Account usage** (the section under the groups in the sidebar): one card per agent sign-in.

1. **Claude Code on a Pro, Max or Ultra plan**: after the first answer the card shows the 5-hour and weekly
   limits, with "resets … (in …)" and "Updated just now". If you have a status line of your own in
   `~/.claude/settings.json`, it still shows in the session, unchanged. One in the project's `.claude/settings.json`
   is not run by Hangar.
2. **At the threshold** (90% by default; change it under **Warn at** in the panel): the window says **near limit**,
   and **Ready for review** gets one item, e.g. "Claude Code: 5-hour limit at 92%". Nothing is paused. A finished
   turn doesn't replace it; **Done** does. More reports in the same window add nothing; once that window's reset
   time has passed, a report past the threshold gives a new item for the new window.
3. **Codex**: the card says "Not reported by Codex" until you tick **Read Codex plan limits from its local session
   log (unofficial)** (the checkbox sits right before its text). Then, after Codex's next answer, it shows its limits "as of" that time (Codex 0.180.x only;
   with an API key, "No plan window (API key)").
4. **Bedrock, Vertex AI, Foundry, or a router** (`CLAUDE_CODE_USE_BEDROCK=1` etc., or `ANTHROPIC_BASE_URL`, set
   when you start Hangar): the card says where the usage is instead, e.g. "Bedrock: no plan window, see your AWS
   console", and a router shows its host only.
5. On a phone-width window the section starts as one line.

## 4c. Without the real agents: stand-ins

This needs the repository (install option A, or clone it). Stand-ins are small scripts named `claude`, `codex`,
`opencode` and `pi` that start like the real agents, use the hooks Hangar sets up for each one, and do what you
type.

1. **Stop Hangar** if it is running: `agent-hangar stop`.
2. **Install the stand-ins** into a new folder, from the `agent-hangar` folder, and put it first on PATH in this
   terminal only:
   - macOS / Linux:

     ```sh
     node scripts/stand-ins.mjs "$HOME/hangar-stand-ins"
     export PATH="$HOME/hangar-stand-ins:$PATH"
     export PI_CODING_AGENT_DIR="$HOME/hangar-stand-ins/pi-agent"
     agent-hangar start
     ```

   - Windows PowerShell:

     ```powershell
     node scripts\stand-ins.mjs "$HOME\hangar-stand-ins"
     $env:Path = "$HOME\hangar-stand-ins;$env:Path"
     $env:PI_CODING_AGENT_DIR = "$HOME\hangar-stand-ins\pi-agent"
     agent-hangar start
     ```

   `PI_CODING_AGENT_DIR` keeps the pi stand-in's session files out of a real `~/.pi`. The Claude Code stand-in
   runs its hooks through `sh` (Git Bash on Windows), like Claude Code.
3. **Launch each kind** as in sections 4 and 4b. The terminal shows `fake <agent> (model …) ready`, and
   `resuming …` after **Resume**.
4. **Type these words** in its terminal, each followed by Enter. You should see:

   | Word | Claude Code | Codex | OpenCode | pi |
   |---|---|---|---|---|
   | `prompt` | Running | (nothing: Codex has no such hook) | Running | Running |
   | `permission` | Inbox: permission | Inbox: "Approval requested: npm test" (it leaves at `stop`) | Inbox: "OpenCode asks to use bash" | (nothing: pi has none) |
   | `allow` | | | the permission item leaves | |
   | `idle` | Inbox: question | | | |
   | `question` / `answer` | | | | Inbox: question / it leaves |
   | `error` | | | Error | Error |
   | `stop` | Ready for review | Ready for review | Ready for review | Ready for review |
   | `bell` | Inbox: "The agent rang the terminal bell" | the same | the same | the same |

   A second `bell` adds nothing while the first is open; `prompt` (Codex: `stop`) clears it.

   An `error` stays in the Inbox after **Resume**, as "Previous run: …", until you dismiss it; the resumed
   session itself shows **○ Idle**.

   For OpenCode and pi, each `stop` adds $0.0125 to the spend in the session's header ("as reported by pi"), and
   the total carries on across **Resume**. Start one with a spend cap of `0.02`: it stops by itself after the
   second `stop` (section 4b, **Spend and the spend cap**).
5. **Afterwards**: `agent-hangar stop`, close the terminal (the PATH change was for it only) and delete the
   stand-ins folder.

## 4d. Packs: Claude Code with crew-core from a local folder

Packs add Hangar Crew's roles, commands and skills to one session. The packs aren't published yet, so try them
from a local copy of hangar-crew, which Hangar labels **development, not verified**.

1. Get the packs: `git clone https://github.com/myszon01/hangar-crew` somewhere outside the trial folder.
2. Stop Hangar (`agent-hangar stop`). In the settings folder (section 5), create or edit `settings.json` so it
   names the `packs` folder of that clone, as an absolute path:

   ```json
   { "developmentPacks": "/Users/you/src/hangar-crew/packs", "runUnverifiedDevelopmentScripts": true }
   ```

   The second line is needed because crew-core has skill scripts (`hangar-plan`'s `*.mjs`), and scripts from a
   folder of yours are your own unverified code, so Hangar refuses them unless you turn this on. Without it,
   crew-core's card lists its scripts and names the setting, and the language packs can't be chosen either.

   On Windows write the path with `\\` or `/`, e.g. `"C:/Users/you/src/hangar-crew/packs"`. Start Hangar again;
   its log says it is loading the pack folders there instead of the pinned packs.
3. **New session**. Under **Packs (optional)** you see crew-core, crew-java, crew-terraform and crew-typescript,
   each labelled **development, not verified**. Open **What crew-core adds**: it lists its skill, the `build` and
   `plan` commands, the planner, tester, developer and reviewer agents, and under **Runs as code** "Your own
   unverified scripts, allowed by runUnverifiedDevelopmentScripts in your settings" and the seven
   `skills/hangar-plan/scripts/*.mjs` files. The language packs say "Nothing: no scripts, shell in its text, hooks or MCP servers."
4. Tick **crew-java**: crew-core is ticked too, greyed, with "Added because a chosen pack requires it."
   Untick crew-java, tick **crew-core** alone, pick **Claude Code** and your trial folder, and **Start session**.
   The session header says **Packs: crew-core**.
5. In Claude Code:
   - type `/`: the list has crew-core's `plan` and `build` commands (Claude Code may show them as
     `/crew-core:plan` and `/crew-core:build`);
   - `/agents` lists planner, tester, developer and reviewer from the crew-core plugin;
   - ask "Which skills do you have?": it names `hangar-plan`;
   - `/plugin` shows crew-core loaded for this session only (from `--plugin-dir`), not installed.
6. Check that nothing changed outside Hangar's folder: `git status` in the trial folder shows only what the agent
   made, and `~/.claude` has no crew-core plugin. The rendered pack is in the session's folder
   (`sessions/<id>/packs/`), and goes when you **Close & remove** the session.
7. **Stop** the session and **Resume** it: the header still says **Packs: crew-core**, and `/plan` is still
   there (Hangar renders the pack again for each run).
8. Optional: **New session** with **Codex**: the Packs choice is off, and says Codex can't take a pack for one
   session without changing your `~/.codex`. OpenCode and pi take packs too (OpenCode not if you have set
   `OPENCODE_CONFIG_DIR` yourself; pi without the agents, which it doesn't have).
9. Optional: the palette (Ctrl+K), then `>pack`: each pack has a **New session with pack …** entry.
10. Optional, OpenCode offline: turn off your network and start an **OpenCode** session with crew-core. It
    should show its prompt within a few seconds (not a minute), with `/plan` there. OpenCode's background install
    of `@opencode-ai/plugin` fails, which is expected. To run the automated version instead, in the clone:
    `AGENT_HANGAR_OPENCODE_BIN=$(command -v opencode) node --test test/agents/opencode-packs-offline.test.ts`
    (it fakes "offline" with a closed proxy; it takes about 5 seconds).
11. **Usage extension (LiteLLM).** The clone also has `crew-usage-litellm`, which only adds a usage provider. It
    isn't in the launcher's Packs list. In **Account usage**, under **Usage extensions**, it is listed as **LiteLLM
    (from crew-usage-litellm, third-party)**, turned **off**, and says it runs `usage/litellm.mjs` every 5 min with
    your PATH, home, locale and proxy settings and `LITELLM_PROXY_URL`, `LITELLM_API_KEY`, none of your other
    environment. Nothing has run yet.
    - Without a LiteLLM proxy, start a stand-in in another terminal (it answers any request with one key at 92% of
      its budget):

      ```bash
      node -e "require('http').createServer((q,s)=>{console.log(q.method,q.url,q.headers.authorization?'with a key':'no key');s.setHeader('Content-Type','application/json');s.end(JSON.stringify({info:{key_alias:'trial',spend:46,max_budget:50,budget_reset_at:new Date(Date.now()+864e5).toISOString(),rpm_limit:60}}))}).listen(4000,'127.0.0.1')"
      ```

    - Stop Hangar, and start it again from a shell with `LITELLM_PROXY_URL=http://127.0.0.1:4000` and
      `LITELLM_API_KEY=sk-trial` set (a real proxy: its URL, and a **virtual** key, never the master key; the
      pack's README says how to put the key in the keychain instead).
    - Turn LiteLLM on. Within a few seconds a card **LiteLLM: trial** appears, "Reported by crew-usage-litellm,
      third-party", with **Budget 92% near limit** ($46.00 of $50.00), "Rate limits: 60 requests/min." and "Key
      from LITELLM_API_KEY, which is less safe than the keychain." With a session running, its inbox gets one
      warning "LiteLLM: trial: Budget at 92%"; the stand-in's terminal shows one `GET /key/info with a key`.
    - Stop the stand-in: at the next run (5 min) the row says "couldn't reach the proxy (ECONNREFUSED)", and the
      card keeps the last answer. Turn LiteLLM off: its card goes at once, and nothing runs again.
12. Remove `developmentPacks` from `settings.json` and restart Hangar: the packs then show
    "isn't released yet", because this build has no published pack to pin.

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

Each session gets its own folder, `sessions/<id>`, inside the state folder, with what Hangar passes the agent
and, once the session ends, `last-output.json` with its last output:

- Claude Code: a settings file, passed with `--settings`;
- Codex: nothing (Hangar's `notify` is passed on the command line with `-c`);
- OpenCode: a plugin and a config file listing it, named by `OPENCODE_CONFIG`;
- pi: an extension, passed with `--extension`.

With packs (section 4d), the session folder also holds `packs/`: each pack rendered for the agent, and one
`instructions.md`. The state folder's `packs/` keeps the checked copies of the packs (and, once packs are
published, their downloaded tarballs).

Hangar does **not** change your `~/.claude`, `~/.codex`, OpenCode or `~/.pi` settings, or your project. The only
files in the trial folder are the ones the agent made.

**To uninstall**:

1. In the dashboard, stop every session. Then run `agent-hangar stop`.
2. A background **session host** process may still be running (it is what keeps sessions alive):
   `agent-hangar status` says "A session host is still running" when it is. End it from
   Activity Monitor or Task Manager (a **node** process), or on macOS or Linux:

   ```sh
   pgrep -f "host/entry.js --state"
   ```

   It prints the host's process id (pid), or nothing if no host is running. To check that it is the host,
   `ps -p <pid> -o args=` shows its command line (it contains `agent-hangar` and `host/entry.js --state`). Then
   end it with `kill <pid>`, using the number it printed. (A `stop --all` command comes later.)
3. Remove the command: `npm unlink -g agent-hangar` (option A) or `npm uninstall -g agent-hangar` (option B).
4. Delete the folders in the table above, the trial folder, and the cloned `agent-hangar` folder (option A).
5. Optional: npm keeps a copy of what it downloaded in its cache (`~/.npm/_cacache`, or
   `%LocalAppData%\npm-cache` on Windows). `npm cache clean --force` empties it; it's shared with everything else
   you install with npm, and nothing in it runs.

## 6. Reporting a problem

Please include:

- what you did, what you expected, and what you saw;
- the output of `agent-hangar doctor` (it has your home folder as `~`, and no file contents or environment
  values; still have a look before you paste it);
- the coordinator's output from the terminal where you ran `agent-hangar start`;
- the session host log: `logs/host-v1.log` in the state folder (table above).

**Before you send logs, read them** and replace your username, home folder, machine name and any project paths
with placeholders. Logs never contain tokens, but they can contain paths. `agent-hangar doctor`'s output already
has them replaced.

## 7. Known gaps in this build

- Codex: approval requests show in the Inbox but are answered in the terminal, and stay until the turn ends.
  Hangar's `notify` replaces your own Codex `notify` in sessions Hangar starts.
- Bells and terminal notifications (OSC 9 / 777) are hints: anything printed in the session's terminal (a `cat`
  of a file, `ssh`, a test that rings the bell) can raise a **Needs you** item, and what it says is whatever was
  printed. It can't do anything from Hangar: look at the terminal, then dismiss it, or carry on and it goes.
- A session launched with no dashboard tab open (from the API, or a tab closed right away) gets no answer to a
  terminal query other than DA1 until a tab is attached. An agent that waits at startup for its cursor position
  keeps waiting: opening its terminal later doesn't answer the query it already sent.
- The spend cap is checked when a turn ends, so it can go over by up to one turn. Claude Code's figure is its own
  estimate (shown, never capped), and Codex reports none in dollars, so neither takes a cap.
- Account usage shows only what an agent reports: nothing for OpenCode and pi, and Codex's only if you turn the
  unofficial log reader on. Claude Code reports plan limits only for Pro, Max and Ultra.
- A usage extension's card is only as right as the extension: it is third-party data, shown and warned on, never
  used for the spend cap. After an error the card keeps the last good answer (its "Updated" time says how old).
- Codex, OpenCode and pi were checked against their sources at the versions in section 1 and tested with
  stand-ins, not yet with live logins; please report anything that differs.
- You answer permission prompts in the terminal, not in the Inbox (deciding from Hangar is planned for v0.2).
  The inbox's preview and **Why:** are for Claude Code only (its tool hooks); other agents' items have their
  message, and an unknown risk.
- Not yet: settings and themes. Ctrl+N opens a browser window in a normal tab; New session is Alt+N (step 9).
- After a session ends you see its last 64 KiB of output, and **Open full log** shows the last 256 KiB as plain
  text. If the session host itself stopped (a crash, or the computer restarted), the session shows as lost and its
  output is gone.
- Each running session keeps the last 2 MiB of output for a tab that reconnects or reloads. Past that, a strip
  above the terminal says earlier output is no longer available, and Hangar asks the program to redraw its
  screen.
- Packs: this build has no published pack to pin, so packs work only from a local folder (section 4d), labelled
  not verified. Codex sessions take no packs.
- Every command has `--help`. `agent-hangar status` shows no session counts; the dashboard has them.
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
its hooks, so our tests can use real payloads. It follows the maintainer's decision of 2026-12-30, under all five of
its conditions:

1. a throwaway Claude account used only for this, never your own or a company account;
2. an empty temporary folder and harmless prompts only ("say hi", "create hello.txt");
3. a scrubber that removes your username, home folder, machine name, paths, emails and all model text;
4. a CI check that rejects any recording that still contains such details;
5. recordings written only by the extract script, never edited by hand.

The capture script, the scrubber and the CI check aren't in this build yet. They come with the step that records,
and that PR will include the exact steps. Until then there is nothing to run here.
