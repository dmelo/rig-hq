# Rig HQ

A pixel-art office for your AI coding agents. Rig HQ shows the [OpenRig](https://openrig.dev) teams running Claude Code and Codex as people at work: every rig is a room off a hallway, every seat is a little person at a desk, and you have the corner office. See at a glance who's working, who's idle and who's waiting on you, which issues each team has in flight, and watch any agent's terminal live.

![Rig HQ in demo mode, animated: seats typing at their desks, people walking the hallway between rooms, hand-off speech bubbles, idle seats with mugs in the coffee room, and a seat queued at the boss's desk under a corkboard of issues](docs/demo.gif)

**Where someone is tells you their state:**

- **At their desk:** working. They type, their screen scrolls green, and a "…" bubble floats over them.
- **In the coffee room:** idle, mug in hand. A seat heads there 15 seconds after going idle, so quick hand-offs don't send people back and forth.
- **Queued at your door:** they need you: a permission or selection prompt, or the seat is held, or was flagged by OpenRig and doesn't look alive. This is close to `rig ps`'s attention count but not the same: Rig HQ also checks the seat's screen (see [How it works](#how-it-works)). They line up in the order they started waiting, with a red "!", and the side panel lists each one with its `tmux attach` command. Answer the prompt and they walk back.

**Conversations:** when a seat creates or hands off a queue item, an envelope flies from sender to recipient; a direct `rig send` message flies as a blue note. Either way the sender says what it's about. When one seat answers another seat's prompt, a yellow card flies and the seat walks over to that desk for a while. The side panel keeps the last few hours; click one to replay it.

**Moments:** "got it" pops over a seat when it claims a queue item, and "✓ done" when it closes one. (An item closed by handing it on shows as the hand-off envelope instead.)

Hover anyone for their runtime, pod, state and work counts. Claude seats wear their pod's colour; Codex seats wear orange with a visor.

**Watch a seat's screen:** click anyone (or a name in the waiting list) to open their terminal, live and in colour. By default it's view only: Rig HQ reads the seat's tmux pane and never types into it. Scroll up to read back and updates pause until you scroll down again; Esc closes it. This needs Rig HQ on the same machine as the rigs.

**Type into a seat (opt-in):** start Rig HQ with `RIG_HQ_INPUT=on`, then click the seat's screen and type, as in `tmux attach`. Below the screen there's also a message box.

- **Keyboard on the screen:** letters, digits, arrows, Enter, Esc, Tab, ⇧Tab, Backspace, Delete, Home, End and Page Up/Down go straight to the seat's pane, in order. That's how you answer a permission or selection prompt from the waiting line, or press Esc to stop a busy seat. While the screen has focus, Esc goes to the seat; click outside, then Esc, to close the screen. Shortcuts with Ctrl, Cmd or Alt stay the browser's, so Ctrl-C is never sent. A paste goes to the message box so you can check it first. On a touch screen, which has no arrows or Esc, a row of key buttons stands in.
- **A message** goes through the daemon, the same as `rig send --raw`: it's pasted and Enter is pressed. OpenRig refuses it while the seat is at a prompt, so a message can't pick an option by accident.
- Keys and typed characters bypass OpenRig's prompt guard and its audit log, which records `rig send --dangerously-interact`. Rig HQ prints each one it sends to its own console.

**The work board (needs a config file):** a corkboard on your office wall with a row of pins per team, one per issue in flight: green is ready, red is blocked, amber waits on you, grey is moving. Click it for the whole board: a row per team, from building to in review, ready for you and merged. Each card says what's in its way; click one for its pull requests, blockers and latest hand-off. Nobody updates it, and nothing on it can be edited. Each room's sign counts its issues too.

![The work board in demo mode: a row per team with cards under building, in review, ready for you and merged; one card is open and shows its two pull requests and a failing check](docs/board.png)

## Run it

Needs Node 22 or later and a running OpenRig daemon. No dependencies to install.

```sh
git clone https://github.com/dmelo/rig-hq && cd rig-hq
node server.mjs               # http://127.0.0.1:7480
```

No OpenRig yet, or just curious? Start it with invented rigs:

```sh
node server.mjs --demo
```

| Variable | Default | |
|---|---|---|
| `PORT` | `7480` | where the office is served |
| `HOST` | `127.0.0.1` | bind address; the page and its event stream have no auth, so keep it on loopback unless you trust the network |
| `DAEMON` | `http://127.0.0.1:7433` | the OpenRig daemon |
| `RIG_HQ_BOSS` | `You` | the name on your office door (`?boss=Name` in the URL overrides it for one page) |
| `RIG_HQ_ALLOWED_HOSTS` | | extra host names to answer to, comma-separated. Rig HQ only answers requests addressed to this machine (loopback, its hostname, its IP addresses), so a web page can't reach it through DNS rebinding; behind a reverse proxy with its own name, add that name here |
| `RIG_HQ_SCREENS` | on | `off` hides seat screens. A screen shows whatever the agent printed, secrets included, to anyone who can open the page |
| `RIG_HQ_INPUT` | off | `on` lets the page type into seats (needs screens on; not in demo mode). Anyone who can open the page can then drive your agents, so keep `HOST` on loopback. Writes must come from a Rig HQ page: the request needs a matching `Origin`, a JSON body and a token that only the page receives |
| `RIG_HQ_BOARD` | `~/.config/rig-hq/board.json` | the work board's config; without the file there is no board |
| `DEMO` | | `1` for demo mode, same as `--demo` |

If the rigs run on another machine, tunnel the port: `ssh -N -L 7480:127.0.0.1:7480 <host>`, then open `http://localhost:7480`.

### The work board's config

```json
{
  "teams": {
    "acme-web": {
      "issues": "WEB-\\d+",
      "url": "https://issues.example.com/browse/{key}",
      "lead": "pm-lead",
      "jira": true,
      "repos": ["acme/web", "acme/api"]
    },
    "mobile": {
      "repos": ["acme/mobile-app", "acme/mobile-api"]
    }
  }
}
```

`acme-web` is the rig's name and `issues` a regular expression for its issue keys. `url` (optional) is where a key links to, `lead` (default `pm-lead`) the seat whose READY reports count, `jira` (default `false`) whether to read the issues' status from Jira, and `repos` the GitHub repos to look in. Pull requests are read with the [`gh`](https://cli.github.com) CLI and its login, and Jira with [`acli`](https://developer.atlassian.com/cloud/acli/) and its login. Edits apply at the next read, without a restart.

A team without `issues`, like `mobile`, has no issue tracker to go by: each of its pull requests is a card, named like `mobile-app#31`. Its `repos` are then required, and two of them can't have the same name under different owners.

Anyone who can open the page sees the issue and pull request titles, private repos included.

## How it works

`server.mjs` is a small bridge. It is read-only unless `RIG_HQ_INPUT=on`, and even then the only write it makes to the daemon is a message send (`POST /api/transport/send`).

- It reads the rigs (`/api/ps`) and each rig's seats (`/api/rigs/:id/nodes`) when the daemon's event stream says something changed, not on a timer. The stream's events are change notifications only, so an event marks its seat's rig stale and that rig's seats are read again, at most once every 5 seconds per rig. A `rig.*` event, or one naming a seat Rig HQ doesn't know yet, re-reads everything, and so does a safety read every 60 seconds. While no page is open, nothing is read; a page that connects gets a fresh read. Working or idle is the daemon's reconciled activity (`activityState.display`, what `rig ps` and the OpenRig TUI show). "Needs you" is a seat waiting for a person: a pending-input count, or the raw hook state for runtimes whose "nothing pending" isn't trusted yet (Codex, in 0.6.5); the seat list doesn't say which runtimes are trusted, so Rig HQ assumes only Claude Code is. When that hook state sees a prompt on a Claude seat and the daemon's reconciled activity doesn't (a permission prompt from a background agent inside the seat, in 0.7.32), Rig HQ looks at the seat's screen: "needs you" if the prompt is there. A held seat is always "needs you". A seat the daemon flagged (attention required, startup failed, an error) is often fine: the flag can mean the daemon couldn't prove, after a restart or relaunch, that the process is the one it launched. So a flagged seat that shows it is alive keeps its working or idle state and gets an amber "unverified" dot by its name. It is alive when its newest hook event is the current occupant's and less than 5 minutes old, or, failing that, when its screen shows the runtime's input box and footer with no dialog or error on it (Rig HQ reads the pane's plain text for this, at most every 20 seconds per seat). A flagged seat back at a shell, stuck on a prompt or a resume picker, or stopped on an error stays "needs you". The rule is in `seat-state.mjs`, with tests (`npm test`). A read that times out (30 seconds; the daemon can be that slow on a busy host) is not an error: the rig keeps the seats last read, its sign says "as of HH:MM", and the side panel says which rigs weren't refreshed. The red banner is for a daemon that refuses the connection, or one that hasn't answered at all yet.
- "Asks for you" lists the questions seats filed for a person and are waiting on: the open queue items OpenRig counts as needing a person (`/api/queue/list?attention=1`, the daemon's source for its UI's "Action required" and "Approval" views), read every 15 seconds while a page is open, oldest first. Click one to read its whole text. Rig HQ only shows them; answer in the OpenRig TUI's Steering. This is different from "Waiting for you", which is seats stuck at a prompt on their own screen. The mapping is in `asks.mjs`, with tests.
- The work board is worked out every 2 minutes while a page is open, from each rig's newest 1000 queue items (open ones first), the branch each seat has checked out, and the repos' pull requests. A queue item is about the issue key its summary starts with; a pull request is about the keys in its branch and those its title starts with. When teams share repos, an issue belongs to the team with the most queue items about it in the last week. **Ready** means the lead sent or received an item whose summary reports each open pull request READY, with the commit it is at now in the summary or body: `AB-1 READY: web 7 at abc1234` or `AB-1: web 7 READY @abc1234`, in capitals. READY in any other sentence doesn't count, and a later "not READY" takes it back. GitHub also has to report no conflict and no failing or running check. A push after that takes it back to "in review". **Blocked** is failing CI, a merge conflict, or a blocked queue item; one blocked on you by name (`RIG_HQ_BOSS`), or on an item sent to you, shows as waiting on you instead. **Quiet** is no activity for a day. With `jira` on, an issue that is done in Jira and has no open pull request leaves the board (one merged in the last 7 days stays under merged), and a card says so when Jira and GitHub disagree. An issue merged longer ago than that stays only while something is left for you. A pull request whose base is another one's branch is blocked until that one merges and the base moves on, unless both are open on the same card; branches such as `main` and `develop` don't count, nor do forks'. A later "Fix first" takes a READY back too, and so do "hold" and "merge after …" in the report itself (in its text too, on a card of one pull request). A ready card shows the lead's last words on it, and, for a team without an issue tracker, up to four sentences the lead wrote that name it: conditions first, from the report's own text and from messages about other pull requests, as the rules can't know every way to say "wait". For a team whose cards are pull requests, a queue item is about the ones its summary starts with, written `mobile-app#31`, `app#31` or `app 31` (`app#31, #32` for a list), a draft counts as building, and so does a seat's branch that has no pull request yet. Only open pull requests with a seat on their branch, an open queue item or one from the last week get a card; the rest are counted under the team's name. The rules are in `board.mjs`, with tests; the reading is in `board-source.mjs`.
- It follows the daemon's event stream (`/api/events`) for queue traffic (`queue.created`, `queue.handed_off`, `queue.claimed`, and `queue.updated` to done) and for one seat answering another's prompt (`transport.prompt_override`). Activity, seat, node, session and queue events only mark a rig for a re-read, never change the display by themselves: "needs you" comes from the daemon's reconciled state, which only a read returns. The first connection replays the newest 200 events (`?replay=200`; without it the daemon sends its whole log, which can be very large); reconnects resume with `Last-Event-ID`.
- While a page is open, every 5 seconds it reads the outbox (`/api/queue/outbox/list?senderSession=…`) of each seat that showed activity in the last minute, for `rig send` messages, and every seat's outbox once when a page connects. Sends without a sender session aren't recorded there, so they don't show.
- It serves `public/` and pushes state and conversations to every open page over server-sent events (`/api/stream`).
- A seat's screen comes from `tmux capture-pane`, read twice a second and sent only when it changes (`/api/pane`). Only seats the daemon lists can be opened, and tmux is called without a shell.
- With input on, `/api/input` takes a message, which goes to the daemon's send route, or a key from a fixed list or a run of printable characters, which go to `tmux send-keys` (`-l` for characters). It answers only seats the daemon lists.

The office is one rectangle at any window width: every row of rooms is as wide as the building and every room as tall as its row, and desks and tables spread out to fill them. Your office comes first, then the rigs by name, and the coffee room last, under the last row when that makes the building shorter. The floor plan is in `public/layout.js`, with tests.

The page is plain JavaScript on a `<canvas>`. All the art is drawn in code, so there are no image assets. The screen panel uses [xterm.js](https://xtermjs.org), loaded from jsDelivr.

## Limits

- **Used with OpenRig 0.6.5 and 0.7.32.** The daemon's HTTP API isn't frozen across releases. Rig HQ ignores fields it doesn't know and shows an unknown state as idle, but a future version may still need changes here.
- Direct messages show up a few seconds late, because the outbox is polled rather than streamed.
- The work board is only as good as what teams write. It relies on queue summaries that start with the issue's key (or the pull request, for a team without issues), and on the lead's READY reports naming each pull request's commit. An issue can look ready too early if its work in another repo hasn't started, and one whose pull request is in a repo missing from the config shows as building until Jira says it's done.

## Where things are

| File | |
|---|---|
| `server.mjs` | the bridge: reads the daemon, serves the page, streams changes to it |
| `seat-state.mjs` | whether a seat is working, idle or needs you |
| `asks.mjs` | "Asks for you" |
| `board.mjs`, `board-source.mjs` | the work board's rules, and what they read |
| `demo.mjs` | the invented rigs of demo mode |
| `public/layout.js` | the floor plan |
| `public/app.js` | drawing, the side panel, the board and the seat screens |
| `test/` | tests, run with `npm test` |

The images in `docs/` are recorded in demo mode, so they never show real work.

## Inspiration

The idea of watching coding agents as pixel people in an office comes from [Pixel Agents](https://github.com/pixel-agents-hq/pixel-agents), which does this for Claude Code sessions. Rig HQ is a separate implementation built around OpenRig's model instead (rigs, pods, seats and their queue), so it can give every rig its own room and show Codex seats too. [claude-office](https://github.com/paulrobello/claude-office) and [Agent Virtual Office](https://github.com/KbWen/agent-virtual-office) explore the same idea. No code or art is taken from any of them.

## License

[MIT](LICENSE)
