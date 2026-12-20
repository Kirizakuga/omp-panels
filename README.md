# omp-panels

A sidebar for [Oh My Pi](https://github.com/can1357/oh-my-pi) that shows the agent's **Thinking**, a **Summary** of each finished prompt, and its **Tool** calls in a terminal pane next to omp.

```
╭─ Thinking ───────────────────────────────╮
│ ▸ fix the parser                         │
│ The tokenizer drops the closing brace    │
│ when a comment precedes it.              │
│ Running bash                             │
╰─ 12–20 of 20 ────────────────────────────╯
╭─ Summary ────────────────────────────────╮
│ ▸ fix the parser                         │
│ Fixed the tokenizer; all 6 tests pass.   │
╰──────────────────────────────────────────╯
╭─ ◆ Read src/tokenizer.ts ────────────────╮
│ export function tokenize(source) {       │
╰──────────────────────────────────────────╯
╭─ ◆ Bash bun test ────────────────────────╮
│ 6 pass                                   │
╰──────────────────────────────────────────╯
```

## Requirements

- Oh My Pi 19.8 or newer (below 20)
- A terminal that can split panes from the command line, for the sidebar to open next to omp:

| Terminal | Notes |
|---|---|
| tmux | Any terminal; checked first, so tmux inside another terminal splits the tmux window |
| Zellij | The size option is ignored; Zellij picks the size |
| herdr | The sidebar's pane closes with it |
| Windows Terminal | |
| WezTerm | |
| kitty | Needs `allow_remote_control yes` in `kitty.conf`; placement follows the `splits` layout |

In any other terminal on Windows, such as VS Code's, the sidebar opens in a console window of its own. On macOS and Linux, `/panels` shows a command instead. Run it in a second terminal window or pane to open the sidebar there.

## Install

```sh
git clone https://github.com/Kirizakuga/omp-panels
omp plugin link ./omp-panels
omp plugin enable omp-panels
```

Restart omp (`/restart`) to load it.

## Usage

| Command | Opens the sidebar |
|---|---|
| `/panels` or `/panels -v` | beside omp, 30% of its width |
| `/panels -h` | below omp |
| `/panels -h 40` | below omp at 40% (any size from 10 to 90) |

Run `/panels` again to close it. With options, an open sidebar moves to the new place.

## What it shows

- **Thinking**: the model's reasoning for the last 30 prompts, each under its prompt, with a Working / Running status line while a turn runs.
- **Summary**: the last paragraph of each finished prompt's reply.
- **Tools**: one card per tool call: a ◆ in the state's color (running, done, failed), the tool and what it works on, and the last lines of its output.

Each box follows its newest content until you scroll it, and stays put while new content arrives.

## Controls

Click into the sidebar pane to use the keys.

| Input | Does |
|---|---|
| Mouse wheel | Scrolls the box under the pointer |
| Tab / Shift+Tab | Moves between boxes (the active one's title is highlighted) |
| ↑ ↓ PgUp PgDn Home End | Scroll the active box; End returns to the newest content |
| Drag a boundary | Resizes the boxes on either side |
| `[` `]` | Shrinks or grows the active box; `0` resets |
| `q` | Closes the sidebar |

To resize the pane itself, use your terminal's own keys, for example **Alt+Shift+arrows** in Windows Terminal.

## Keeping omp's chat uncluttered

The sidebar does not change omp's own transcript. To show thinking and tool cards only in the sidebar, set these in omp's settings:

```yaml
hideThinkingBlock: true
display:
  toolActivity: hidden   # or concise; Ctrl+Shift+O cycles it
```

## How it works

The extension listens to omp's message and tool events and writes a small state file to `omp-panels` in the system temp folder. `/panels` splits omp's pane through the terminal's command line (`tmux`, `zellij`, `herdr`, `wt.exe`, `wezterm cli` or `kitty @`). The new pane runs `extensions/sidebar.ts`, which redraws when that file changes. It makes no model calls and adds nothing to the model's prompt. The sidebar exits when you close it, when omp exits, or when its pane is closed.

## Development

```sh
bun test    # or: BUN_BE_BUN=1 omp test
```
