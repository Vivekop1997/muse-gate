#!/usr/bin/env bash
# Puts the code in a private GitHub repo; GitHub then builds the Docker image. Run again to publish changes.
set -euo pipefail
cd "$(dirname "$0")"
[ -d .git ] || git init -q -b main
git add -A
if git ls-files | grep -qE '^(\.env$|data/)' || git grep --cached -qE '[0-9]{8,}:AA[A-Za-z0-9_-]{30,}'; then echo "Stopped: secrets or data would be uploaded."; exit 1; fi
git diff --cached --quiet || git commit -qm "Update Muse Gate"
git remote get-url origin >/dev/null 2>&1 || gh repo create muse-gate --private --source=. --remote=origin
gh auth setup-git
git push -u origin main
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "Building the image (1 to 2 minutes)..."; sleep 10
gh run watch -R "$REPO" --exit-status "$(gh run list -R "$REPO" -L1 --json databaseId -q '.[0].databaseId')" >/dev/null && echo "✓ Image ready: ghcr.io/${REPO,,}:latest" || { echo "✗ Build failed: gh run view -R $REPO --log-failed"; exit 1; }
