@echo off
rem 启动示例工程：装依赖 → 构建库 → 起 dev server
rem
rem   start.bat              普通启动
rem   start.bat --no-build   跳过库构建（库没改过时更快）
rem   start.bat --rebuild    强制重装依赖
rem
rem 库是通过 file: 链接进来的，示例消费的是它的 dist\，改完库源码必须重新构建。
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "LIB_DIR=..\3d-home-renderer"
set "PORT=5178"
set "DO_BUILD=1"
set "REINSTALL=0"

:parse
if "%~1"=="" goto parsed
if /i "%~1"=="--no-build" set "DO_BUILD=0" & shift & goto parse
if /i "%~1"=="--rebuild" set "REINSTALL=1" & shift & goto parse
if /i "%~1"=="-h" goto help
if /i "%~1"=="--help" goto help
echo 未知参数: %~1  (试 --help)
exit /b 1
:parsed

where node >nul 2>nul
if errorlevel 1 echo 找不到 node，请先安装 Node.js 18 或更高版本 & exit /b 1
where npm >nul 2>nul
if errorlevel 1 echo 找不到 npm & exit /b 1

for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%v"
set /a NODE_MAJOR_CHECK=NODE_MAJOR 2>nul
if !NODE_MAJOR_CHECK! LSS 18 echo Node 版本过低，需要 18+ & exit /b 1

if not exist "%LIB_DIR%" echo 找不到库仓库 %LIB_DIR% —— 两个仓库需要并排放在同一目录下 & exit /b 1

rem ---- 1. 依赖 ----
if "!REINSTALL!"=="1" goto install_app
if not exist "node_modules\vite" goto install_app
goto deps_lib
:install_app
echo -^> 安装示例依赖...
call npm install --no-audit --no-fund
if errorlevel 1 exit /b 1
:deps_lib

if "!REINSTALL!"=="1" goto install_lib
if exist "%LIB_DIR%\node_modules\typescript" goto build_lib
:install_lib
echo -^> 安装库依赖...
pushd "%LIB_DIR%"
call npm install --no-audit --no-fund
if errorlevel 1 popd & exit /b 1
popd
:build_lib

rem ---- 2. 构建库 ----
if "!DO_BUILD!"=="0" goto check_dist
echo -^> 构建库（示例读的是 dist\，不是源码）...
pushd "%LIB_DIR%"
call npm run build
if errorlevel 1 popd & echo 库构建失败，先单独跑一次 npm run build 看报错 & exit /b 1
popd
:check_dist

if not exist "%LIB_DIR%\dist\index.js" echo 库没有构建产物 %LIB_DIR%\dist\index.js & exit /b 1

rem ---- 3. 起服务 ----
echo.
echo   示例地址   http://localhost:%PORT%/pages/interior.html
echo   参考场景   http://localhost:%PORT%/legacy/scene.html
echo.
echo   诊断参数   ?lights=sun  只看太阳        ?noenv=1  关环境光
echo              ?noshadow=1  关阴影          ?lights=sun^&noenv=1  最干净的窗棂影子
echo.
echo   改库源码后需要重新构建:  cd %LIB_DIR%  &&  npm run dev:lib   (watch 模式)
echo.

call npx vite --port %PORT% --strictPort
exit /b %errorlevel%

:help
echo 启动示例工程：装依赖 -^> 构建库 -^> 起 dev server
echo.
echo   start.bat              普通启动
echo   start.bat --no-build   跳过库构建（库没改过时更快）
echo   start.bat --rebuild    强制重装依赖
exit /b 0
