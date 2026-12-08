#!/usr/bin/env bash
# 在任意仓库里初始化阶段标签。用法：./scripts/init-labels.sh owner/repo
set -euo pipefail
REPO="${1:?用法: $0 owner/repo}"
mk() { gh api "repos/$REPO/labels" -f name="$1" -f color="$2" -f description="$3" >/dev/null && echo "已创建 $1" || echo "跳过 $1（可能已存在）"; }
mk "阶段:1-起稿"   "c5def5" "写手起稿中（如 Claude）"
mk "阶段:2-一审"   "fbca04" "审稿 A 审阅中（如 Codex）"
mk "阶段:3-改稿"   "f9a03f" "根据一审意见改稿中"
mk "阶段:4-二审"   "d4a5f5" "审稿 B 审阅中（如 Gemini）"
mk "阶段:5-待拍板" "0e8a16" "等待仓库主人决定合并或关闭"
