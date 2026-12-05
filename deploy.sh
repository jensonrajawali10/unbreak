#!/usr/bin/env bash
# Deploy Unbreak to Cloud Run. Key is read from a local file and passed as an env var; never committed.
set -euo pipefail
export PATH="/home/box/google-cloud-sdk/bin:$PATH"
PROJECT=gdp-event-cirrkg
REGION=asia-southeast1
KEY_FILE=${KEY_FILE:-/home/box/secrets/gemini_api_key}
ENV_FLAGS=()
if [ -s "$KEY_FILE" ]; then ENV_FLAGS=(--set-env-vars "GEMINI_API_KEY=$(tr -d '\n' < "$KEY_FILE"),MANAGED_TIMEOUT_MS=90000"); fi
gcloud run deploy unbreak --source . --project "$PROJECT" --region "$REGION" \
  --allow-unauthenticated --memory 512Mi --timeout 3600 --min-instances 1 --quiet "${ENV_FLAGS[@]}"
gcloud run services describe unbreak --project "$PROJECT" --region "$REGION" --format='value(status.url)'
