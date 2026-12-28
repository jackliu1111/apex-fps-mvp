#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
URL="${APEX_VERIFY_URL:-http://127.0.0.1:${APEX_VERIFY_PORT:-8795}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

REQUIRED_ASSETS=(
  "site/assets/vendor/mediabunny.mjs"
  "site/assets/vendor/ort.wasm.min.mjs"
  "site/assets/vendor/ort-wasm-simd-threaded.mjs"
  "site/assets/vendor/ort-wasm-simd-threaded.wasm"
  "site/assets/efficientsed/model.json"
  "site/assets/efficientsed/fmn10-tf256.onnx"
  "site/assets/efficientsed/frontend.json"
)

for rel in "${REQUIRED_ASSETS[@]}"; do
  if [[ ! -f "${REPO_ROOT}/${rel}" ]]; then
    echo "FAIL: Missing required asset: ${rel}" >&2
    exit 1
  fi
done
echo "OK: Required runtime and EfficientSED assets present"

if [[ -f "${REPO_ROOT}/site/assets/aim-detector/model.json" && -f "${REPO_ROOT}/site/assets/aim-detector/apex-v8n-640-int8.onnx" ]]; then
  echo "OK: Optional Aim Review YOLO detector assets present"
else
  echo "WARN: Optional Aim Review detector assets missing (Aim Review falls back to health-bar detection)"
fi

(cd "${REPO_ROOT}/tests/fixtures/recordings-v1" && shasum -a 256 -c SHA256SUMS >/dev/null)
echo "OK: Tier 1 fixtures (recordings-v1 A/B/C.mp4) SHA-256 verified"

for path in "/" "/assets/efficientsed/model.json" "/app.js"; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${URL}${path}")"
  if [[ "${code}" != "200" ]]; then
    echo "FAIL: GET ${URL}${path} returned HTTP ${code}" >&2
    exit 1
  fi
done
echo "OK: Server responds HTTP 200 for /, model manifest, and app.js at ${URL}"

check_hash() {
  local rel="$1"
  local url_path="$2"
  local local_hash remote_hash
  local_hash="$(shasum -a 256 "${REPO_ROOT}/${rel}" | awk '{print $1}')"
  remote_hash="$(curl -fsS --max-time 3 "${URL}${url_path}" | shasum -a 256 | awk '{print $1}')"
  if [[ "${local_hash}" != "${remote_hash}" ]]; then
    echo "FAIL: ${URL}${url_path} (${remote_hash}) does not match checkout ${rel} (${local_hash}). Wrong branch or stale server!" >&2
    exit 1
  fi
}

check_hash "site/index.html" "/index.html"
check_hash "site/app.js" "/app.js"
echo "OK: Served files match current checkout ($(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo 'no-git'))"
echo "DOCTOR PASS: ${URL} is ready for verification"
