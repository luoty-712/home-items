@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo   居家物品智能收纳管理助手 · AI 拍照识别版
echo   ============================================
echo   会打开两个窗口：
echo     1) 网页服务（localhost:8848）
echo     2) AI 识别代理（localhost:8899）
echo   两个窗口都别关，关掉就等于停掉服务。
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo   [X] 没找到 node，请先装 Node.js：https://nodejs.org/
  pause
  exit /b 1
)

if not exist "dashscope-key.txt" (
  echo   [!] 没找到 dashscope-key.txt
  echo       把阿里云百炼的 API Key 粘进这个文件再运行。
  echo.
  pause
  exit /b 1
)

start "收纳-网页服务 8848" cmd /c "node serve.js"
timeout /t 2 >nul
start "收纳-AI识别 8899" cmd /c "node proxy.js"
timeout /t 3 >nul
start "" "http://localhost:8848/index.html"

echo   已启动。浏览器里点「拍照」或「从相册选」，
echo   照片进来后点「识别」，字段会自动填好。
echo.
timeout /t 4 >nul
exit /b 0
