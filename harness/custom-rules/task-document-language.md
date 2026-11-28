# 任务文档语言规则

本项目自有规则，优先级高于生成规则的默认表述。所有生成或实质性修订的任务文档必须使用简体中文描述。

## 适用范围

- `.harness/tasks/<version>/modules/**` 下的任务包文档：`proposal.md`、`design.md`、`testing.md`、`testplan.yaml`、`acceptance-report.md`、完成/验收报告、返工任务文档、任务计划。
- `.harness/changes/<change>.md` 标准流程变更记录。
- 由 `harness/process_rules/` 模板生成的其他任务说明、任务计划与交接文档。

本规则不改变产品代码、产品界面文案或 `docs/` 架构文档的语言，除非用户另行要求。

## 中文内容

下列叙述性内容使用简体中文：

- 背景与目标、需求与验收描述、范围与边界、方案与取舍、风险、未解决问题。
- 测试用例的场景、前置条件、输入、动作与断言说明。
- 验收 findings、文档一致性结论、变更摘要、交付说明、遗留与交接事项。
- 表格中的自由文本单元格，如 `requirement`、`boundary`、`tradeoff`、`success_evidence`、`non_goal`、`assertion`、`reason` 等。
- `task.yaml`、`testplan.yaml` 中除固定枚举、标识符和路径外的自由文本值。

中文描述必须完整、准确、可供独立评审；不得因翻译省略限制条件、失败场景、证据位置或未解决项。

## 保持原样的内容

以下内容由检查脚本或工具按字面匹配，必须保留英文或原文，不翻译：

- Markdown 固定章节标题（如 `## Background and Goal`、`## Requirement Review`、`## Findings`、`## Conclusion`、`## Verification`、`## Coverage`）以及固定字段名、表格列名（如 `proposal_id`、`change_id`、`status`、`assertion`）。
- YAML 键名与枚举值（如 `planned`、`covered`、`gap`、`manual`、`disabled`、`not-applicable`、`unit`、`dv`、`integration`、`new`、`backward-compatible`、`migration-required`、`breaking`）。
- 固定前缀与标记（如 `not-applicable: <reason>`、`None: <concrete reason>`）。
- 稳定标识符（`proposal_id`、`change_id`、用例 ID、任务 ID、提交哈希）、模块名、文件名、仓库路径、命令、代码片段、日志、错误信息、外部接口与字段名。
- 需要逐字引用的原文；可在其后用中文补充说明。

## 一致性与存量文档

- 新生成或实质性修订的任务文档按本规则使用中文；已存在的英文历史文档不因本规则强制回溯翻译，但在被重写或大幅修改时应改为中文。
- 翻译或改写不得改变已确认的需求、用例 ID、断言含义或验收结论；原文可能存在歧义时，保留关键英文术语并在括号内给出中文解释。