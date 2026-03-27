@echo off
cd /d "%~dp0"

echo ============================================================
echo  Paula Bot - First Time Setup
echo ============================================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed.
    echo Please download and install it from: https://nodejs.org
    echo Then run this setup again.
    pause
    exit /b 1
)

echo [1/2] Installing dependencies...
npm install

echo.
echo [2/2] Installing Chromium browser...
npx playwright install chromium

echo.
echo ============================================================
echo  Setup complete! Run run.bat to start the bot.
echo ============================================================
pause
