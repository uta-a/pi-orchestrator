# Changelog

## [0.2.0] - 2026-12-11

### Added
- パッケージ同梱の `agents/*.md` 定義（`executor`, `reviewer`, `security-auditor`, `test-engineer`, `researcher`）を配布・自動読み込みに対応
- 階層オーバーライド（`project > user > bundled`）でのエージェント定義探索（`.pi/agents/`, `.claude/agents/`, `~/.pi/agent/agents/`, `~/.claude/agents/`）
- Claude Code 互換ツール名マッピング（`Read`/`Grep`/`Glob`/`Bash`/`Edit`/`MultiEdit`/`Write`/`LS`）および `tools` / `disallowedTools` フィルタリング
- 各レビューツール・ディスパッチでの `reviewer` 指定と、読み込み済みエージェント確認コマンド `/orchestrator agents`

## [0.1.0] - 2026-12-11

### Added
- 初回リリース: Main Planner × 並列 Executor サブエージェント × Adversarial Reviewer / Gate
- `/model` 一覧への `Orchestrator(<model>)` 仮想モデル登録
- `/routing` インタラクティブ TUI（モデル選択 → 役割選択 → Effort 選択・複数バッジ表示）
- `/orchestrator` スラッシュコマンドおよび Effort タブ補完
