#!/usr/bin/env bash
set -euo pipefail

: "${RENDER_API_KEY:?Set RENDER_API_KEY in the production environment}"
: "${RENDER_SERVICE_ID:?Set RENDER_SERVICE_ID in the production environment}"
: "${RENDER_SERVICE_URL:?Set RENDER_SERVICE_URL in the production environment}"
[[ "$RENDER_SERVICE_ID" =~ ^srv-[a-zA-Z0-9]+$ && "$RENDER_SERVICE_URL" =~ ^https://[a-zA-Z0-9.-]+$ ]] ||
  { echo 'Invalid Render service ID or HTTPS origin'; exit 1; }

latest="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha')"
if [[ "$latest" != "$GITHUB_SHA" ]]; then
  echo 'Deployment skipped because main has advanced.' >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

endpoint="https://api.render.com/v1/services/$RENDER_SERVICE_ID/deploys"
render() { curl --fail --silent --show-error --max-time 20 -H "Authorization: Bearer $RENDER_API_KEY" "$@"; }

# Resume an existing request on reruns. A failed or deactivated release can be redeployed.
previous="$(render "$endpoint?limit=20" | jq -r --arg sha "$GITHUB_SHA" '
  [.[] | .deploy | select(.commit.id == $sha and
    (.status | IN("created", "queued", "build_in_progress", "pre_deploy_in_progress", "update_in_progress", "live")))]
  | first | .id // empty')"
if [[ -n "$previous" ]]; then
  deploy_id="$previous"
else
  body="$(jq -nc --arg commit "$GITHUB_SHA" '{commitId:$commit}')"
  deploy_id="$(render -H 'Content-Type: application/json' --data "$body" "$endpoint" | jq -er '.id')"
fi
echo "Render deploy ID: $deploy_id"

for ((attempt = 1; attempt <= 65; attempt++)); do
  if ! deploy="$(render "$endpoint/$deploy_id")"; then
    sleep 12
    continue
  fi
  if ! jq -e --arg sha "$GITHUB_SHA" '.commit.id == null or .commit.id == $sha' <<< "$deploy" >/dev/null; then
    echo 'Render returned a deployment for a different commit'
    exit 1
  fi
  status="$(jq -er '.status' <<< "$deploy")"
  case "$status" in
    live)
      jq -e --arg sha "$GITHUB_SHA" '.commit.id == $sha' <<< "$deploy" >/dev/null ||
        { echo 'Render did not identify the live commit'; exit 1; }
      if curl --fail --silent --show-error --max-time 10 "$RENDER_SERVICE_URL/health/ready" |
          jq -e --arg sha "$GITHUB_SHA" '.status == "ready" and .commit == $sha' >/dev/null; then
        echo "Render release $GITHUB_SHA is live and MongoDB is ready." >> "$GITHUB_STEP_SUMMARY"
        exit 0
      fi ;;
    build_failed|pre_deploy_failed|update_failed|canceled|deactivated)
      echo "Render deploy ended in state $status"; exit 1 ;;
  esac
  sleep 12
done
echo 'Render release or database readiness verification timed out'
exit 1
