#!/usr/bin/env bash
# 在任意仓库里初始化阶段标签。用法：./scripts/init-labels.sh owner/repo
set -euo pipefail
REPO="${1:?用法: $0 owner/repo}"
mk() { gh api "repos/$REPO/labels" -f name="$1" -f color="$2" -f description="$3" >/dev/null && echo "已创建 $1" || echo "跳过 $1（可能已存在）"; }
mk "阶段:1-起稿"   "c5def5" "写手起稿中（如 Claude）"
mk "阶段:2-审稿"   "fbca04" "Codex 或 Gemini 审阅中"
mk "阶段:3-改稿"   "f9a03f" "根据审稿意见改稿中"
mk "阶段:4-待拍板" "0e8a16" "审稿通过，等仓库主人决定合并"
