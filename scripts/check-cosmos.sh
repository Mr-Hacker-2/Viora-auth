#!/usr/bin/env bash
# Checks that NVIDIA's hosted Cosmos3 Nano endpoint answers for your key. Run it from your own computer:
#   NVIDIA_API_KEY=nvapi-... bash scripts/check-cosmos.sh
# The key is read from the environment and is never stored in this repository.
#   A JSON reply (even an error such as 401 or 422) means the endpoint exists.
#   "404 page not found" as plain text means NVIDIA has no route at that URL for you.
set -u
: "${NVIDIA_API_KEY:?Set NVIDIA_API_KEY first, e.g. NVIDIA_API_KEY=nvapi-... bash scripts/check-cosmos.sh}"
URL="${NVIDIA_VIDEO_URL:-https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano}"
echo "POST $URL"
curl --silent --show-error --request POST --url "$URL" \
  --header "Authorization: Bearer $NVIDIA_API_KEY" \
  --header 'Content-Type: application/json' \
  --header 'Accept: application/json' \
  --write-out '\n\nHTTP %{http_code}  (%{content_type})\n' \
  --data-binary @- <<'JSON'
{"messages":[{"role":"user","content":""}]}
JSON
