@echo off
rem Guides you through the setup and starts the bot. Double-click it, or run .\setup.cmd in PowerShell.
cd /d "%~dp0plugin"
node -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)" 2>nul || (
  echo Node.js 22.12 or newer is needed. To install it now, press a key. To stop, close this window.
  pause >nul
  winget install --exact --id OpenJS.NodeJS.LTS
  echo.
  echo Close this window, then run setup.cmd again.
  pause
  exit /b 1
)
echo Installing what the bot needs...
call npm install --no-fund --no-audit --loglevel=error || (
  pause
  exit /b 1
)
call npm run setup --silent
pause
