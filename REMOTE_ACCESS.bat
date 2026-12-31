@echo off
where tailscale >nul 2>&1
if errorlevel 1 (
    echo Install Tailscale on Windows and sign in: https://tailscale.com/download/windows
    pause
    exit /b 1
)
echo Private Tailscale Serve only. Do not use Funnel or router port forwarding.
echo If this PC already uses Tailscale Serve, check the existing configuration first.
tailscale serve status
echo Start TradeDesk Server first, then enable private HTTPS access.
pause
tailscale serve --bg http://127.0.0.1:8767
tailscale serve status
echo Copy the printed https://...ts.net URL into the mobile App Server tab or Chrome.
pause
