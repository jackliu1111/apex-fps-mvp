#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
PORT="${APEX_VERIFY_PORT:-8795}"
RUN_ID="${APEX_VERIFY_RUN_ID:-$(date +%Y%m%d-%H%M%S)-$$}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --run-id) RUN_ID="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

URL="http://127.0.0.1:${PORT}"
SCRATCH_DIR="/tmp/apex-verify-${RUN_ID}"
EVIDENCE_DIR="${REPO_ROOT}/work/verify-evidence/${RUN_ID}"

if curl -fsS --max-time 1 "${URL}/" >/dev/null 2>&1; then
  echo "ERROR: Port ${PORT} is already serving traffic at ${URL}. Pick an isolated port (--port) instead of sharing an instance." >&2
  exit 1
fi

mkdir -p "${SCRATCH_DIR}" "${EVIDENCE_DIR}"

nohup python3 -u "${REPO_ROOT}/model_web_ui/browser.prototype/serve.py" --port "${PORT}" \
  >"${SCRATCH_DIR}/server.log" 2>&1 </dev/null &
PID=$!
echo "${PID}" >"${SCRATCH_DIR}/server.pid"
echo "${PORT}" >"${SCRATCH_DIR}/server.port"

READY=0
for _ in $(seq 1 40); do
  if ! kill -0 "${PID}" 2>/dev/null; then
    echo "ERROR: serve.py (PID ${PID}) exited before becoming ready. Log:" >&2
    cat "${SCRATCH_DIR}/server.log" >&2
    rm -rf "${SCRATCH_DIR}"
    exit 1
  fi
  if curl -fsS --max-time 1 "${URL}/index.html" >/dev/null 2>&1 \
     && curl -fsS --max-time 1 "${URL}/assets/efficientsed/model.json" >/dev/null 2>&1 \
     && curl -fsS --max-time 1 "${URL}/app.js" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done

if [[ "${READY}" -ne 1 ]]; then
  echo "ERROR: Server at ${URL} did not become ready within 10s." >&2
  kill "${PID}" 2>/dev/null || true
  cat "${SCRATCH_DIR}/server.log" >&2
  rm -rf "${SCRATCH_DIR}"
  exit 1
fi

cat <<EOF
APEX_VERIFY_RUN_ID=${RUN_ID}
APEX_VERIFY_PORT=${PORT}
APEX_VERIFY_URL=${URL}
APEX_VERIFY_PID=${PID}
APEX_VERIFY_EVIDENCE_DIR=${EVIDENCE_DIR}
EOF
