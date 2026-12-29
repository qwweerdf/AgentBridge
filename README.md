# bridge (AgentBridge CLI)

Move AI coding agent sessions between Claude Code and Codex through a canonical AEX master copy.


## Install (no Node.js needed - the installer downloads Node 22 if missing)

macOS / Linux:
```bash
curl -fsSL https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/install.sh | sh
```

Windows (PowerShell):
```powershell
irm https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/install.ps1 | iex
```

Local checkout: `./install.sh` (or `powershell -ExecutionPolicy Bypass -File .\install.ps1`).
After installing, open a new terminal and run `bridge --help`.

```bash
bridge list                 # discover local Claude Code / Codex sessions
bridge switch <id|path> --to codex|claude [--cwd <dir>]
```

`switch`:
1. parses the source session into the canonical AEX pack at `~/.agentbridge/sessions/<id>/` (`manifest.json` + `events.jsonl`)
2. projects that pack into a NEW native session file for the target agent (atomic, never overwrites)
3. prints the `claude --resume <id>` / `codex resume <id>` command and a loss report

Env overrides: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGENTBRIDGE_HOME`.

Requires Node >= 22.18 (runs `.ts` directly). `npm test`, `npm run typecheck`.

Ported from [session-migrate](https://github.com/xhluca/session-migrate) (MIT) — see NOTICE.
