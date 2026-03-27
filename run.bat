@echo off
cd /d "%~dp0"

echo ============================================================
echo  Paula Bot
echo ============================================================
echo.
echo  Flags:
echo    (no flag)   - run lectures + review
echo    --review    - skip lectures, go straight to review
echo    --midterm   - midterm mode (show questions + answers)
echo.

set /p FLAG="Enter flag (or press Enter for default): "

if "%FLAG%"=="" (
    node bot.js
) else (
    node bot.js %FLAG%
)

pause
