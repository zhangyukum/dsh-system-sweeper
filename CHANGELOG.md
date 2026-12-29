# Changelog

## 1.1.0 — 2026-12-29

- **New `sweeper_fix` tool**: full closed loop — scan → auto-fix reversible items (rename-archive stale temp files as `*.sweeper_archived_<ts>`, never delete) → re-scan to verify → write `latest_fix.md` with before/after counts and append an `autofix` entry to `ledger.jsonl`.
- 30-minute periodic auto-fix loop (configurable `intervalMin`, default 30) in addition to the read-only scan.
- Items that cannot be safely auto-fixed are listed with reason / responsible party / minimal action; never over-reaches across sessions, never displays secret values.
- Desensitized default config: `workspace` left empty to use the current working directory (no machine-specific path).

## 1.0.0 — 2026-12-29

- First local release: `sweeper_scan` (read-only audit: cross-session red-task leak, plaintext credential hints, stale temp files, stale heartbeats, unowned/blocked/duplicate tasks), `sweeper_clean` (dry-run by default, `confirm=true` rename-archive only), `sweeper_status`.
- Red lines built in: never delete (rename-archive only), never change thresholds, never place orders, never steal focus or pop up windows.
