@echo off
chcp 65001 > nul
setlocal enabledelayedexpansion
echo ========================================================
echo  🛠️  BIÊN DỊCH TOOL ĐKHP GOLANG SANG FILE THỰC THI .EXE
echo ========================================================
echo.

cd /d "%~dp0go-backend"

if not defined KEY_SERVER_URL set /p "KEY_SERVER_URL=Nhap URL Cloudflare Worker (vi du https://tooldkhp-golang.xxx.workers.dev): "
if not defined KEY_SERVER_URL (
    echo [x] Can URL Cloudflare Worker de build EXE co key.
    pause
    exit /b 1
)

rem Chuan hoa URL (bo /admin.html va dau / o cuoi neu nguoi dung lo dan vao)
set "KEY_SERVER_URL=%KEY_SERVER_URL: =%"
set "KEY_SERVER_URL=%KEY_SERVER_URL:/admin.html=%"
if "%KEY_SERVER_URL:~-1%"=="/" set "KEY_SERVER_URL=%KEY_SERVER_URL:~0,-1%"

if /i not "%KEY_SERVER_URL:~0,8%"=="https://" (
    echo [x] URL phai bat dau bang https:// ^(vi du: https://tooldkhp-golang.xxx.workers.dev^)
    pause
    exit /b 1
)

echo [*] May chu Key Cloudflare: %KEY_SERVER_URL%
echo [*] Đang kiểm tra mã nguồn Go và tải dependencies...
go mod download
if %ERRORLEVEL% neq 0 (
    echo [x] Lỗi: Không thể tải dependencies Go. Vui lòng kiểm tra kết nối mạng và Go SDK.
    pause
    exit /b %ERRORLEVEL%
)

echo [*] Đang biên dịch tối ưu hóa (stripping debug info)...
go build -ldflags "-s -w -X dkhp-backend/config.LicenseServerURL=%KEY_SERVER_URL%" -o "%~dp0dkhp-tool-golang.exe" main.go
if %ERRORLEVEL% neq 0 (
    echo [x] Lỗi biên dịch thất bại!
    pause
    exit /b %ERRORLEVEL%
)

echo [*] Đang đóng gói thư mục phát hành sạch dist-exe\ ...
set "DIST_DIR=%~dp0dist-exe"
if exist "%DIST_DIR%" rmdir /s /q "%DIST_DIR%"
mkdir "%DIST_DIR%\public"
copy /y "%~dp0dkhp-tool-golang.exe" "%DIST_DIR%\dkhp-tool-golang.exe" > nul
xcopy "%~dp0public" "%DIST_DIR%\public" /e /i /y /q > nul
if exist "%DIST_DIR%\public\admin.html" del /q "%DIST_DIR%\public\admin.html"

echo.
echo ========================================================
echo  ✅ BIÊN DỊCH & ĐÓNG GÓI THÀNH CÔNG!
echo  📁 File thực thi: %~dp0dkhp-tool-golang.exe
echo  📦 Thư mục gửi người dùng: %DIST_DIR%
echo  🔑 Trang Admin duy nhất: %KEY_SERVER_URL%/admin.html
echo ========================================================
echo.
pause
