@echo off
chcp 65001 >nul
echo ==========================================
echo  CITY 7 Online - Veroeffentlichung bei Cloudflare
echo  (Der Server laeuft danach bei Cloudflare, nicht auf diesem PC)
echo ==========================================
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js fehlt. Bitte zuerst installieren: https://nodejs.org  ^(LTS-Version^), dann diese Datei erneut starten.
  pause
  exit /b 1
)
cd /d "%~dp0"
call npm install
if errorlevel 1 goto fail
echo.
echo Gleich oeffnet sich der Browser: bei Cloudflare anmelden und "Allow" klicken.
call npx wrangler login
if errorlevel 1 goto fail
call npx wrangler deploy
if errorlevel 1 goto fail
echo.
echo FERTIG. Die Adresse deines Spiels steht oben (https://city7-online....workers.dev).
pause
exit /b 0
:fail
echo.
echo Es ist ein Fehler aufgetreten - bitte die Meldung oben lesen.
pause
exit /b 1
