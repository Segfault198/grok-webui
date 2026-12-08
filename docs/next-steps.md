# grok-webui — next steps

Product tree: [Segfault198/grok-webui](https://github.com/Segfault198/grok-webui) `main`.
Live house deploy is branch `ops/tench` (cherry-pick / soak; do not edit that tree for product work).

## On main

- Ask-user and exit-plan ExtResponse schemas match current Grok ACP
- No post-handshake `initialized` notification
- Interactive gates replay to new SSE clients; resolve broadcasts so peer UIs dismiss
- New chat ignores a prior session’s stream; composer drafts do not leak
- Optimistic YOU bubbles reapply only while a turn is in flight
- ACP session unload: idle 20 min (`SESSION_IDLE_MS`), logout, shutdown. Switching chats does not `session/close`
- Path A: withhold `fs.readTextFile` on verified grok ≥ 1.0.4 (`GROK_ACP_READ_TEXT_FILE`)

## Backlog

- Path C: composer attach as ACP image content blocks (today: path hint + CLI `read_file`)
- Desk ↔ phone keep-bar / shared ACP conversation (not just shared disk)
