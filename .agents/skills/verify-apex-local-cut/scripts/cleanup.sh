#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
RUN_ID="${APEX_VERIFY_RUN_ID:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "${RUN_ID}" ]]; then
  echo "ERROR: Pass --run-id <id> or set APEX_VERIFY_RUN_ID" >&2
  exit 2
fi

SCRATCH_DIR="/tmp/apex-verify-${RUN_ID}"
EVIDENCE_DIR="${REPO_ROOT}/work/verify-evidence/${RUN_ID}"

if [[ -f "${SCRATCH_DIR}/server.pid" ]]; then
  PID="$(cat "${SCRATCH_DIR}/server.pid")"
  if [[ "${PID}" =~ ^[0-9]+$ ]] && kill -0 "${PID}" 2>/dev/null; then
    kill "${PID}" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "${PID}" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "${PID}" 2>/dev/null; then
      kill -9 "${PID}" 2>/dev/null || true
    fi
    echo "OK: Stopped server PID ${PID}"
  else
    echo "OK: Server PID ${PID} already exited"
  fi
else
  echo "OK: No server PID file found for run ${RUN_ID}"
fi

rm -rf "${SCRATCH_DIR}"
echo "OK: Removed scratch directory ${SCRATCH_DIR}"

if [[ -d "${EVIDENCE_DIR}" ]]; then
  COUNT="$(find "${EVIDENCE_DIR}" -type f | wc -l | tr -d ' ')"
  echo "OK: Evidence preserved at ${EVIDENCE_DIR} (${COUNT} files)"
else
  echo "WARN: Evidence directory ${EVIDENCE_DIR} does not exist"
fi
