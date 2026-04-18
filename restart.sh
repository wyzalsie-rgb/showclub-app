#!/bin/bash
# Uruchom: bash restart.sh
# Zatrzymuje stary serwer i uruchamia nowy

echo "🔄 Zatrzymuję stary serwer ShowClub..."
pkill -f "node server.js" 2>/dev/null
sleep 1

echo "✅ Uruchamiam nowy serwer..."
cd /Users/macintoshhd/showclub-app
node server.js
