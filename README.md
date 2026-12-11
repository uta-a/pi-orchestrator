# pi-orchestrator

Pi 向けの自律オーケストレーション拡張プラグイン。  
`/model` 一覧に `Orchestrator(<model>)` 仮想モデルを追加し、**メイン (Planner) × サブエージェント (Executor / Specialist) × 敵対レビュー (Adversarial Review / Gate)** の 3 役割をインプロセスで連携させます。

親セッションのモデル自体はターン途中で切り替えず、選択したメインモデルに固定したまま Executor / Reviewer サブエージェントをスポーンします。

## アーキテクチャ

```text
ユーザー ──要望/対話──▶ メイン (Planner: Orchestrator(<model>)) ──最終完了報告──▶ ユーザー
                           │                       ▲
           事前計画レビュー  │                       │ 成果物・監査結果 / Re-plan要求
           (承認/拒否)      ▼                       │
                   敵対レビュー (Adversarial Review / Gate)
                   - 計画・成果物の批判的監査
                   - セキュリティ・脆弱性チェック
                   - 物理 Gate（Main書込禁止 / 破壊コマンド拒否）
                           ▲                       │
        成果物・実行履歴の監査 │                       ▼ 承認 (Pass) / 拒否 (自動修正リトライ)
                   サブエージェント (Executor / Specialist)
                   - edit / write / bash / powershell / MCP / 並列処理
```

## `/model` からの起動

Pi の `/model` 一覧に `Orchestrator(<model>) [orchestrator]`（例: `Orchestrator(glm-5.3-flash) [orchestrator]`）が表示されます。

- **`Orchestrator(...)` を選ぶだけで Orchestrator モードが自動的に ON** になります（Main の Thinking Effort は Pi 標準のモデル選択・Shift+Tab に追従）。
- 通常の物理モデルへ戻すと Orchestrator モードは自動的に OFF になり、通常通りの直接編集へ戻ります。
- `plannerModel` が未固定のときは、直前に選んだ物理モデルに合わせて `/model` の `Orchestrator(<model>)` も自動追従します。複数並べたい場合は設定の `plannerModels` 配列で指定できます。

## `/routing` インタラクティブ TUI（おすすめ）

`/routing`（または `/orchestrator routing`）を実行すると、`/model` と同じ検索可能な TUI で各モデルのルーティングと Effort を設定できます。

```text
/routing
  → モデル一覧（検索可、モデル名の横に [Main:high] [Subagent:low] [Reviewer:xhigh] のように複数バッジ表示）
  → Enter でモデルを選択
  → 役割を選択（Main (Planner) / Subagent (Executor) / Reviewer (Adversarial)）
  → Effort を選択（off / minimal / low / medium / high / xhigh / max / inherit）
  → 即時保存してモデル一覧に戻る（バッジ更新済み）
  → モデル一覧で Esc を押して退出
```

## スラッシュコマンド

`/orchestrator` はタブ補完に対応しており、サブエージェント (Executor) と敵対レビュアーの **モデルと Effort** をワンライナーでも対話 UI でも設定・保存 (`~/.pi/agent/pi-orchestrator.json`) できます。

```text
# サブエージェント (Executor) のモデル & Effort を設定（alias: subagent, exec）
/orchestrator executor                             # 対話 UI でモデル → Effort を順に選択
/orchestrator executor glm-5.3-flash low           # モデルと Effort を一発指定
/orchestrator executor opencode-go/glm-5.3-flash medium
/orchestrator executor inherit high                # Main と同じモデル + Effort=high
/orchestrator executor low                         # Effort のみ変更

# 敵対レビュアー (Reviewer) のモデル & Effort を設定（alias: review）
/orchestrator reviewer                             # 対話 UI でモデル → Effort を順に選択
/orchestrator reviewer claude-opus-4-6 xhigh       # モデルと Effort を一発指定
/orchestrator reviewer inherit high
/orchestrator reviewer max                         # Effort のみ変更

# /model 一覧に出す Orchestrator(...) のメイン物理モデルを固定/自動追従へ戻す（alias: main）
/orchestrator planner opencode-go/glm-5.3-flash
/orchestrator planner auto

# 状態確認・エージェント定義一覧・対話メニュー・手動 ON/OFF
/orchestrator status
/orchestrator agents
/orchestrator config
/orchestrator on | off | auto
```

## 同梱・カスタム `agents/*.md` 定義

プラグインの [agents/](agents/) に標準エージェント定義を同梱しており、以下の優先順位（後ろが優先）で自動読み込みします：

1. パッケージ同梱 `agents/*.md`（`executor`, `reviewer`, `security-auditor`, `test-engineer`, `researcher`）
2. ユーザー定義 `~/.claude/agents/*.md` → `~/.pi/agent/agents/*.md`
3. プロジェクト定義 `<cwd>/.claude/agents/*.md` → `<cwd>/.pi/agents/*.md`

読み込み状況は `/orchestrator agents` で確認できます。カスタム定義の例：

```markdown
---
name: docs-writer
role: executor
description: Technical documentation specialist
tools: Read, Grep, Glob, Edit, Write
model: inherit
effort: low
maxTurns: 12
---
Focus on clear, accurate technical documentation matching the codebase.
```

- `role`: `executor` または `reviewer`（省略時は名前に `review` / `audit` を含めば `reviewer`、それ以外は `executor`）
- `model` / `effort`: 省略（または `inherit`）時は `/routing` の設定に従います
- `role: reviewer` のエージェントには、Markdown の `tools` 記載にかかわらず物理 Adversarial Gate による読み取り専用制約が常に適用されます

指定可能な Effort: `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `inherit`

## 導入・起動

```bash
# 一度だけ試す
pi -e ./pi-orchestrator/src/index.ts

# 起動時から Orchestrator モデルを選ぶ
pi -e ./pi-orchestrator/src/index.ts --model "orchestrator/Orchestrator(glm-5.3-flash)"

# パッケージとしてインストール
pi install git:github.com/uta-a/pi-orchestrator
```

## 設定

`~/.pi/agent/settings.json` の `"orchestrator"` または `~/.pi/agent/pi-orchestrator.json` で設定できます（後者が優先）。

```json
{
  "orchestrator": {
    "alwaysActive": false,
    "plannerModel": null,
    "plannerModels": [],
    "executorModel": null,
    "executorEffort": "medium",
    "reviewerModel": null,
    "reviewerEffort": "high",
    "requirePlanReview": true,
    "requireArtifactReview": true,
    "autoFixRetries": 1,
    "maxParallelExecutors": 4,
    "maxTurnsPerExecutor": 40,
    "maxTurnsPerReviewer": 20,
    "maxToolCallsPerTask": 100,
    "allowSubagentDelegation": true,
    "blockMainWrites": true,
    "blockDestructiveExecutorCommands": true,
    "extraBlockedCommandPatterns": []
  }
}
```
