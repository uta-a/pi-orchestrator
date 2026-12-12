# Changelog

## [0.3.0] - 2026-12-12

### Changed
- デフォルトのターン数上限を Executor は 20 → 40、Reviewer は 10 → 20 に引き上げ。ツール呼び出し上限（`maxToolCallsPerTask`）は 24 → 100 回に変更
- 計画レビューと成果物レビューの固定上限（それぞれ 16 回、20 回）を撤廃し、どちらも `maxToolCallsPerTask` に従うように変更
- 設定可能な最大値を Executor 200 ターン、Reviewer 100 ターン、ツール呼び出し 500 回に拡張。`orchestrator_dispatch` のタスク別 `max_turns` も最大 200 に変更

## [0.2.1] - 2026-12-11

### Fixed
- `isReadOnlyShellCommand` のシェル分割とリダイレクト判定を引用符対応に修正（`grep -n "a\|b"` や `rg "a > b|c; d"` などの引用符内メタ文字が誤ってパイプ／リダイレクト扱いになりブロックされる問題を解消。閉じられていない引用符は fail-closed で拒否）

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
