#!/bin/sh
set -eu

INDEX_FILE="/usr/share/nginx/html/index.html"

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/</\\u003c/g; s/>/\\u003e/g'
}

if [ -f "$INDEX_FILE" ] && { [ -n "${AEGIS_HUB_URL:-}" ] || [ -n "${AEGIS_WS_URL:-}" ]; }; then
  CFG="{"
  SEP=""
  if [ -n "${AEGIS_HUB_URL:-}" ]; then
    CFG="${CFG}\"hubUrl\":\"$(json_escape "$AEGIS_HUB_URL")\""
    SEP=","
  fi
  if [ -n "${AEGIS_WS_URL:-}" ]; then
    CFG="${CFG}${SEP}\"wsUrl\":\"$(json_escape "$AEGIS_WS_URL")\""
  fi
  CFG="${CFG}}"

  TAG="<script>window.__AEGIS_CONFIG__=${CFG};</script>"
  TMP_FILE="$(mktemp)"
  awk -v tag="$TAG" '
    { gsub(/<script>window\.__AEGIS_CONFIG__=.*?<\/script>/, ""); }
    /<\/head>/ { sub(/<\/head>/, tag "\n  </head>"); }
    { print }
  ' "$INDEX_FILE" > "$TMP_FILE"
  mv "$TMP_FILE" "$INDEX_FILE"
fi

exec nginx -g "daemon off;"
