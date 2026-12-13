#!/usr/bin/env bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Precisas de instalar o Node.js (https://nodejs.org, versão 18 ou superior)."; exit 1; }
[ -d node_modules ] || npm install --omit=dev
exec node server.js
