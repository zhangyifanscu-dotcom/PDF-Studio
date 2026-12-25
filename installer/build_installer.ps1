#Requires -Version 5.1
<#
.SYNOPSIS
    PDF Studio 一键构建脚本：生成图标 → PyInstaller 打包主程序 → 冻结态冒烟 → 测试 → 编译 Inno Setup 安装程序。

.DESCRIPTION
    版本号唯一事实来源为 backend\config.py 的 APP_VERSION。
    每次升级版本只需修改 APP_VERSION，然后双击 installer\build_installer.bat
    （或运行本脚本），即可在 dist\ 下得到：
        dist\PDFStudio\PDFStudio.exe                 （onedir 主程序目录）
        dist\PDFStudio-Setup-<version>.exe           （Inno Setup 安装程序）

    常用参数：
        -SkipIcon         跳过重新生成 assets\pdf_studio.ico
        -SkipPyInstaller  跳过 PyInstaller 打包（复用 dist\PDFStudio）
        -SkipSmoke        跳过冻结态四项接口冒烟
        -SkipTests        跳过 tests\test_updater.py / test_desktop_bridge.py
        -SkipInstaller    跳过 Inno Setup 编译
        -SmokePort <n>    指定冒烟端口（默认自动选择空闲端口）
        -IsccPath <path>  显式指定 ISCC.exe
        -ForceDownloadLanguage
                          强制重新下载 Inno Setup 官方简体中文语言文件

    依赖：
        .venv 中已安装 requirements.txt 与 pyinstaller；
        Inno Setup 6（默认路径或 PATH 中能找到 ISCC.exe，未安装时脚本会给出 winget 命令）。
#>
[CmdletBinding()]
param(
    [switch]$SkipIcon,
    [switch]$SkipPyInstaller,
    [switch]$SkipSmoke,
    [switch]$SkipTests,
    [switch]$SkipInstaller,
    [int]$SmokePort = 0,
    [string]$IsccPath = '',
    [switch]$ForceDownloadLanguage
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# 任何未捕获的终止错误都以非零退出码结束，方便 .bat / CI 判断构建失败。
trap {
    Write-Host ''
    Write-Host ("[PDF Studio] 构建失败：" + $_.Exception.Message) -ForegroundColor Red
    Write-Host ("  位置：" + $_.InvocationInfo.PositionMessage) -ForegroundColor DarkYellow
    exit 1
}

try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = (Resolve-Path (Join-Path $ScriptDir '..')).Path
Set-Location $Root

function Write-Step([string]$Title) {
    Write-Host ''
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
    Write-Host ("  " + $Title) -ForegroundColor Cyan
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
}

function Format-Size([long]$Bytes) {
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return ("$Bytes B")
}

# 调用原生命令时临时把 ErrorActionPreference 设为 Continue（兼容 Windows PowerShell 5.1 对
# 原生命令 stderr 的误判），并严格检查退出码。
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $FilePath @Arguments
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) {
        throw "命令失败（退出码 $code）：$FilePath $($Arguments -join ' ')"
    }
}

function Find-FreeTcpPort {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    }
    finally {
        $listener.Stop()
    }
}

function Invoke-WithRetry {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Action,
        [int]$TimeoutSeconds = 10,
        [int]$DelayMilliseconds = 250
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ($true) {
        try {
            return (& $Action)
        }
        catch {
            if ((Get-Date) -ge $deadline) { throw }
            Start-Sleep -Milliseconds $DelayMilliseconds
        }
    }
}

# ---------------------------------------------------------------------------
# 0. 基本检查与版本号
# ---------------------------------------------------------------------------
Write-Host 'PDF Studio · Windows 安装程序构建' -ForegroundColor Green

$Python = Join-Path $Root '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $Python)) {
    throw "未找到虚拟环境：$Python。请先在项目根目录创建 .venv 并安装 requirements.txt 与 pyinstaller。"
}

$ConfigPy = Join-Path $Root 'backend\config.py'
$configText = [System.IO.File]::ReadAllText($ConfigPy, [System.Text.Encoding]::UTF8)
$versionMatch = [regex]::Match($configText, '(?m)^APP_VERSION\s*=\s*["'']([^"'']+)["'']')
if (-not $versionMatch.Success) {
    throw "无法从 backend\config.py 读取 APP_VERSION。"
}
$Version = $versionMatch.Groups[1].Value.Trim()

# PEP 440 风格的版本号 → Windows 四段 FILEVERSION（如 1.0.0 → 1.0.0.0）。
$numericVersion = ($Version -split '-')[0]
$versionParts = @()
foreach ($piece in $numericVersion.Split('.')) {
    $m = [regex]::Match($piece, '^\d+')
    if ($m.Success) { $versionParts += [int]$m.Value } else { $versionParts += 0 }
}
while ($versionParts.Count -lt 4) { $versionParts += 0 }
$VersionQuad = ($versionParts[0..3] -join '.')

$ExePath = Join-Path $Root 'dist\PDFStudio\PDFStudio.exe'
$SetupPath = Join-Path $Root ("dist\PDFStudio-Setup-{0}.exe" -f $Version)
$SpecPath = Join-Path $ScriptDir 'pdf_studio.spec'
$IssPath = Join-Path $ScriptDir 'pdf_studio.iss'
$IconScript = Join-Path $ScriptDir 'generate_icon.py'
$IconPath = Join-Path $Root 'assets\pdf_studio.ico'

Write-Host ("  版本（backend\config.py APP_VERSION）：{0}  →  FILEVERSION {1}" -f $Version, $VersionQuad)
Write-Host ("  项目根目录：{0}" -f $Root)

# ---------------------------------------------------------------------------
# 1. 生成多分辨率图标
# ---------------------------------------------------------------------------
if ($SkipIcon) {
    Write-Host "`n[1/5] 跳过图标生成（-SkipIcon）" -ForegroundColor Yellow
}
else {
    Write-Step "[1/5] 生成多分辨率图标 assets\pdf_studio.ico"
    Invoke-Native -FilePath $Python -Arguments @($IconScript, '--verify')
}

if (-not (Test-Path -LiteralPath $IconPath)) {
    throw "缺少应用图标：$IconPath。请去掉 -SkipIcon 重新运行，或先执行 installer\generate_icon.py。"
}

# ---------------------------------------------------------------------------
# 2. PyInstaller 打包 onedir 主程序
# ---------------------------------------------------------------------------
if ($SkipPyInstaller) {
    Write-Host "`n[2/5] 跳过 PyInstaller 打包（-SkipPyInstaller），复用 $ExePath" -ForegroundColor Yellow
    if (-not (Test-Path -LiteralPath $ExePath)) { throw "未找到可复用的主程序：$ExePath" }
}
else {
    Write-Step "[2/5] PyInstaller 打包 dist\PDFStudio\PDFStudio.exe（onedir · windowed）"
    $pyinstallerVersion = ''
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $pyinstallerVersion = (& $Python -m PyInstaller --version 2>$null | Out-String).Trim()
    }
    catch { $pyinstallerVersion = '' }
    finally { $ErrorActionPreference = $previousEap }
    if ($LASTEXITCODE -ne 0 -or -not $pyinstallerVersion) {
        throw "当前 .venv 未安装 PyInstaller。请先执行：`n    .\.venv\Scripts\python.exe -m pip install pyinstaller`n然后重新运行本脚本。"
    }
    Write-Host ("  PyInstaller 版本：{0}" -f $pyinstallerVersion)

    $workPath = Join-Path $Root 'build\pyinstaller'
    $distPath = Join-Path $Root 'dist'
    Invoke-Native -FilePath $Python -Arguments @(
        '-m', 'PyInstaller',
        '--noconfirm', '--clean',
        '--distpath', $distPath,
        '--workpath', $workPath,
        '--log-level', 'WARN',
        $SpecPath
    )
}

if (-not (Test-Path -LiteralPath $ExePath)) {
    throw "PyInstaller 打包后仍未找到 $ExePath。"
}
if (-not (Test-Path -LiteralPath (Join-Path $Root 'dist\PDFStudio\_internal\frontend\index.html'))) {
    throw "打包产物缺少前端资源：dist\PDFStudio\_internal\frontend\index.html"
}
$ocrModels = @(Get-ChildItem -LiteralPath (Join-Path $Root 'dist\PDFStudio\_internal\rapidocr_onnxruntime\models') -Filter '*.onnx' -ErrorAction SilentlyContinue)
if ($ocrModels.Count -lt 3) {
    throw "打包产物缺少 RapidOCR ONNX 模型（期望 3 个，实际 $($ocrModels.Count) 个）。"
}
Write-Host ("  主程序：{0}（{1}）" -f $ExePath, (Format-Size (Get-Item -LiteralPath $ExePath).Length))

# ---------------------------------------------------------------------------
# 3. 冻结态冒烟：--web --no-browser，校验 4 个 GET 接口后关闭并检查进程
# ---------------------------------------------------------------------------
if ($SkipSmoke) {
    Write-Host "`n[3/5] 跳过冻结态冒烟（-SkipSmoke）" -ForegroundColor Yellow
}
else {
    Write-Step '[3/5] 冻结态冒烟验证（PDFStudio.exe --web --no-browser）'
    $port = if ($SmokePort -gt 0) { $SmokePort } else { Find-FreeTcpPort }
    $smokeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("pdfstudio_smoke_" + [guid]::NewGuid().ToString('N'))
    $smokeData = Join-Path $smokeRoot 'data'
    New-Item -ItemType Directory -Force -Path $smokeRoot | Out-Null
    $stdoutLog = Join-Path $smokeRoot 'stdout.log'
    $stderrLog = Join-Path $smokeRoot 'stderr.log'

    $savedDataDir = $env:PDF_STUDIO_DATA_DIR
    $env:PDF_STUDIO_DATA_DIR = $smokeData
    $process = $null
    try {
        $process = Start-Process -FilePath $ExePath -PassThru `
            -ArgumentList @('--web', '--no-browser', '--port', "$port") `
            -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
        Write-Host ("  已启动 PID {0}，端口 {1}；数据目录隔离于 {2}" -f $process.Id, $port, $smokeData)
        if ($null -eq $savedDataDir) { Remove-Item Env:\PDF_STUDIO_DATA_DIR -ErrorAction SilentlyContinue }
        else { $env:PDF_STUDIO_DATA_DIR = $savedDataDir }

        $baseUrl = "http://127.0.0.1:$port"
        $health = $null
        $deadline = (Get-Date).AddSeconds(90)
        while ($true) {
            if ($process.HasExited) {
                $errText = ''
                if (Test-Path -LiteralPath $stderrLog) { $errText = Get-Content -LiteralPath $stderrLog -Raw -ErrorAction SilentlyContinue }
                throw "PDFStudio.exe 启动后提前退出（退出码 $($process.ExitCode)）。stderr: $errText"
            }
            try {
                $resp = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
                if ($resp.StatusCode -eq 200) { $health = $resp; break }
            }
            catch {
                if ((Get-Date) -ge $deadline) { throw "等待 /api/health 就绪超时（90 秒）：$($_.Exception.Message)" }
                Start-Sleep -Milliseconds 400
            }
        }
        $healthJson = $health.Content | ConvertFrom-Json
        if ($healthJson.status -ne 'ok') { throw "/api/health 返回异常：$($health.Content)" }
        if ($healthJson.version -ne $Version) { throw "/api/health 版本不符：期望 $Version，实际 $($healthJson.version)" }
        Write-Host ("  GET /api/health           200  status=$($healthJson.status) version=$($healthJson.version)")

        $homeResponse = Invoke-WebRequest -Uri "$baseUrl/" -UseBasicParsing -TimeoutSec 15
        if ($homeResponse.StatusCode -ne 200 -or $homeResponse.Content -notmatch 'PDF Studio') { throw "首页响应异常（HTTP $($homeResponse.StatusCode)）" }
        Write-Host ("  GET /                     {0}  {1} chars，包含 PDF Studio" -f $homeResponse.StatusCode, $homeResponse.Content.Length)

        $engines = Invoke-WebRequest -Uri "$baseUrl/api/engines" -UseBasicParsing -TimeoutSec 30
        if ($engines.StatusCode -ne 200) { throw "/api/engines 响应异常（HTTP $($engines.StatusCode)）" }
        $enginesJson = $engines.Content | ConvertFrom-Json
        $engineCount = @($enginesJson.PSObject.Properties).Count
        if ($engineCount -lt 1) { throw "/api/engines 返回为空" }
        Write-Host ("  GET /api/engines          {0}  返回 {1} 个字段" -f $engines.StatusCode, $engineCount)

        $update = Invoke-WebRequest -Uri "$baseUrl/api/update/settings" -UseBasicParsing -TimeoutSec 15
        if ($update.StatusCode -ne 200) { throw "/api/update/settings 响应异常（HTTP $($update.StatusCode)）" }
        $updateJson = $update.Content | ConvertFrom-Json
        if (-not $updateJson.frozen) { throw "/api/update/settings 中 frozen 应为 true（确认是冻结态）" }
        if ($updateJson.current_version -ne $Version) { throw "/api/update/settings 版本不符：$($updateJson.current_version)" }
        if ($updateJson.repo -ne 'zhangyifanscu-dotcom/PDF-Studio') { throw "/api/update/settings 默认仓库不符：$($updateJson.repo)" }
        Write-Host ("  GET /api/update/settings  {0}  current_version=$($updateJson.current_version) frozen=$($updateJson.frozen) repo=$($updateJson.repo)" -f $update.StatusCode)
        Write-Host '  冻结态冒烟通过：4/4 接口响应正常。'
    }
    finally {
        if ($null -eq $savedDataDir) { Remove-Item Env:\PDF_STUDIO_DATA_DIR -ErrorAction SilentlyContinue }
        else { $env:PDF_STUDIO_DATA_DIR = $savedDataDir }

        if ($null -ne $process -and -not $process.HasExited) {
            try { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } catch { }
            try { [void]$process.WaitForExit(15000) } catch { }
        }
        # 二次确认：不会留下同路径的 PDFStudio.exe 残留进程。
        $leftovers = @(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue | Where-Object {
                try { $_.Path -eq $ExePath } catch { $false }
            })
        if ($leftovers.Count -gt 0) {
            foreach ($leftover in $leftovers) {
                try { Stop-Process -Id $leftover.Id -Force -ErrorAction SilentlyContinue } catch { }
            }
            Start-Sleep -Milliseconds 800
            $stillThere = @(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue | Where-Object {
                    try { $_.Path -eq $ExePath } catch { $false }
                })
            if ($stillThere.Count -gt 0) {
                Write-Warning "冒烟结束后仍有 PDFStudio 残留进程：$($stillThere.Id -join ', ')"
            }
            else { Write-Host '  已强制结束冒烟进程，端口已释放，无残留进程。' }
        }
        else { Write-Host '  冒烟进程已退出，无残留进程。' }

        try { Remove-Item -LiteralPath $smokeRoot -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

# ---------------------------------------------------------------------------
# 4. 既有测试回归（更新器 + 桌面桥接）
# ---------------------------------------------------------------------------
if ($SkipTests) {
    Write-Host "`n[4/5] 跳过既有测试（-SkipTests）" -ForegroundColor Yellow
}
else {
    Write-Step '[4/5] 既有测试：tests\test_updater.py + tests\test_desktop_bridge.py'
    Invoke-Native -FilePath $Python -Arguments @('-m', 'pytest', '-q', 'tests/test_updater.py', 'tests/test_desktop_bridge.py')
}

# ---------------------------------------------------------------------------
# 5. Inno Setup 6 编译安装程序
# ---------------------------------------------------------------------------
if ($SkipInstaller) {
    Write-Host "`n[5/5] 跳过 Inno Setup 编译（-SkipInstaller）" -ForegroundColor Yellow
}
else {
    Write-Step "[5/5] Inno Setup 6 编译 dist\PDFStudio-Setup-$Version.exe"

    $languageFile = Join-Path $ScriptDir 'third_party\ChineseSimplified.isl'
    if (-not (Test-Path -LiteralPath $languageFile) -or $ForceDownloadLanguage) {
        $languageUrl = 'https://raw.githubusercontent.com/jrsoftware/issrc/main/Files/Languages/ChineseSimplified.isl'
        Write-Host "  正在获取 Inno Setup 官方简体中文语言文件：$languageUrl"
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $languageFile) | Out-Null
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $languageUrl -UseBasicParsing -TimeoutSec 60 -OutFile $languageFile
        if (-not (Test-Path -LiteralPath $languageFile)) { throw '下载 Inno Setup 中文语言文件失败。' }
    }

    if (-not (Test-Path -LiteralPath (Join-Path $Root 'dist\PDFStudio\PDFStudio.exe'))) {
        throw "未找到 dist\PDFStudio\PDFStudio.exe，无法编译安装程序。"
    }

    $candidates = @()
    if ($IsccPath) { $candidates += $IsccPath }
    $cmd = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe') }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe') }
    $iscc = $null
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { $iscc = (Resolve-Path -LiteralPath $candidate).Path; break }
    }
    if (-not $iscc) {
        throw "未找到 Inno Setup 6 的 ISCC.exe。请先安装：`n    winget install --id JRSoftware.InnoSetup -e --silent --accept-package-agreements --accept-source-agreements`n或用 -IsccPath 指定 ISCC.exe 的完整路径。"
    }
    Write-Host ("  ISCC：{0}" -f $iscc)

    Invoke-Native -FilePath $iscc -Arguments @(
        "/DMyAppVersion=$Version",
        "/DMyAppVersionQuad=$VersionQuad",
        $IssPath
    )

    if (-not (Test-Path -LiteralPath $SetupPath)) {
        throw "ISCC 编译完成但未找到预期产物：$SetupPath"
    }
}

# ---------------------------------------------------------------------------
# 6. 汇总
# ---------------------------------------------------------------------------
Write-Step '构建完成 · 产物汇总'
if (Test-Path -LiteralPath $ExePath) {
    $exeItem = Get-Item -LiteralPath $ExePath
    $distBytes = (Get-ChildItem -LiteralPath (Join-Path $Root 'dist\PDFStudio') -Recurse -File | Measure-Object -Property Length -Sum).Sum
    Write-Host ("  主程序      : {0}" -f $exeItem.FullName)
    Write-Host ("                EXE {0} · 整个 dist\PDFStudio 目录 {1}" -f (Format-Size $exeItem.Length), (Format-Size $distBytes))
}
if (Test-Path -LiteralPath $SetupPath) {
    $setupItem = Get-Item -LiteralPath $SetupPath
    $hash = (Get-FileHash -LiteralPath $setupItem.FullName -Algorithm SHA256).Hash
    Write-Host ("  安装程序    : {0}" -f $setupItem.FullName)
    Write-Host ("                大小 {0} · SHA256 {1}" -f (Format-Size $setupItem.Length), $hash)
}
elseif (-not $SkipInstaller) {
    Write-Warning "未找到安装程序产物：$SetupPath"
}
Write-Host ''
Write-Host '下一步：直接双击安装程序，或把 dist\PDFStudio-Setup-<version>.exe 作为 GitHub Release 的 .exe 资产上传（自动更新会下载并引导运行它）。' -ForegroundColor Green
