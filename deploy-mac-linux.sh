#!/usr/bin/env bash
# CITY 7 Online – Veröffentlichung bei Cloudflare (der Server läuft danach bei Cloudflare, nicht auf diesem Computer)
set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js fehlt: https://nodejs.org (LTS) installieren und erneut starten."; exit 1; }
npm install
echo "Gleich öffnet sich der Browser: bei Cloudflare anmelden und „Allow“ klicken."
npx wrangler login
npx wrangler deploy
echo "FERTIG. Die Adresse deines Spiels steht oben (https://city7-online.….workers.dev)."
