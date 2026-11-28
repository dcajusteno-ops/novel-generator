@echo off
chcp 65001 >nul
cd /d "%~dp0"
title AI 长篇小说生成器（开发模式）

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo 未检测到 Node.js。
  echo 请先安装 Node.js 22.5 或更高版本：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo 开发模式：改代码会自动热更新，但页面切换比生产模式慢（每个页面首次访问要等 webpack 编译）。
echo 平时使用请双击 start.bat。
echo.
node scripts/start.mjs --dev %*

if errorlevel 1 (
  echo.
  echo 启动失败，按任意键关闭窗口。
  pause >nul
)
