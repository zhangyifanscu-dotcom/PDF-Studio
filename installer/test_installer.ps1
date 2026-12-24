#requires -Version 5.1
# PDF Studio 安装/卸载沙箱验证（可选验收脚本，可重复运行）。
#
# 使用 /CURRENTUSER + 自定义 /DIR 安装到 build\installer_sandbox\PDF Studio（临时沙箱），
# 验证：程序文件、HKCU 卸载注册表项（名称/版本/发布者/UninstallString/DisplayIcon/EstimatedSize）、
# 桌面与开始菜单快捷方式、已安装程序可运行且默认使用便携数据、保留数据卸载、
# 重新安装数据保留、/DELETEDATA 卸载清理两处数据与整个安装目录。
# 前置条件：系统当前没有同名 AppId 的卸载项、桌面/开始菜单没有 PDF Studio 快捷方式
# （否则脚本直接中止，避免影响已有安装）；结束时在 finally 中清理全部测试痕迹。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File installer\test_installer.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File installer\test_installer.ps1 -KeepLogs

[CmdletBinding()]
param(
    [string]$SetupPath = '',
    [switch]$KeepLogs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ConfigPy = Join-Path $Root 'backend\config.py'
$configText = [System.IO.File]::ReadAllText($ConfigPy, [System.Text.Encoding]::UTF8)
$versionMatch = [regex]::Match($configText, '(?m)^APP_VERSION\s*=\s*["'']([^"'']+)["'']')
if (-not $versionMatch.Success) { throw '无法从 backend\config.py 读取 APP_VERSION。' }
$Version = $versionMatch.Groups[1].Value.Trim()
if (-not $SetupPath) { $SetupPath = Join-Path $Root ("dist\PDFStudio-Setup-{0}.exe" -f $Version) }
$sandboxRoot = Join-Path $Root 'build\installer_sandbox'
$installDir = Join-Path $sandboxRoot 'PDF Studio'
$logDir = Join-Path $sandboxRoot 'logs'

$AppKeyName = '{6777E81B-05C9-4824-870F-1BD99AD232E7}_is1'
$hkcuKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$AppKeyName"
$hklmKey = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$AppKeyName"
$hklmWowKey = "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$AppKeyName"

$DesktopDir = [Environment]::GetFolderPath('Desktop')
$ProgramsDir = [Environment]::GetFolderPath('Programs')
$desktopLnk = Join-Path $DesktopDir 'PDF Studio.lnk'
$startGroup = Join-Path $ProgramsDir 'PDF Studio'
$localHome = Join-Path $env:LOCALAPPDATA 'PDF Studio'
$localHomeExistedBefore = Test-Path -LiteralPath $localHome

$script:PassCount = 0
$script:Failures = New-Object System.Collections.Generic.List[string]

function Write-Section([string]$Title) {
    Write-Host ''
    Write-Host ('-' * 70) -ForegroundColor DarkCyan
    Write-Host ('  ' + $Title) -ForegroundColor Cyan
    Write-Host ('-' * 70) -ForegroundColor DarkCyan
}

function Assert-That {
    param([bool]$Condition, [string]$Message)
    if ($Condition) {
        $script:PassCount++
        Write-Host ("  [PASS] " + $Message) -ForegroundColor Green
    }
    else {
        $script:Failures.Add($Message)
        Write-Host ("  [FAIL] " + $Message) -ForegroundColor Red
    }
}

function Wait-Until {
    param([scriptblock]$Condition, [int]$TimeoutSeconds = 90, [int]$DelayMs = 400)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds $DelayMs
    }
    return $false
}

function Get-ShortcutInfo([string]$Path) {
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($Path)
    return [pscustomobject]@{ Target = $sc.TargetPath; Icon = $sc.IconLocation; Args = $sc.Arguments; WorkDir = $sc.WorkingDirectory }
}

function Invoke-Setup {
    param([string[]]$Tasks = @('desktopicon', 'startmenuicon'), [string]$LogName = 'install.log', [switch]$AllUsers)
    $log = Join-Path $logDir $LogName
    $taskList = ($Tasks -join ',')
    $argList = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=`"$installDir`"", "/TASKS=$taskList", "/LOG=`"$log`"")
    if ($AllUsers) { $argList += '/ALLUSERS' } else { $argList += '/CURRENTUSER' }
    $p = Start-Process -FilePath $SetupPath -ArgumentList $argList -PassThru -Wait
    return $p.ExitCode
}

function Invoke-Uninstall {
    param([string[]]$ExtraArgs = @(), [string]$LogName = 'uninstall.log')
    $uninst = Join-Path $installDir 'unins000.exe'
    $log = Join-Path $logDir $LogName
    $argList = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') + $ExtraArgs + @("/LOG=`"$log`"")
    $p = Start-Process -FilePath $uninst -ArgumentList $argList -PassThru -Wait
    # Inno 的卸载程序会把自身复制到临时目录再执行，原进程可能提前返回；轮询直到卸载项与 unins000.exe 消失。
    $done = Wait-Until -TimeoutSeconds 120 -Condition {
        (-not (Test-Path -LiteralPath $hkcuKey)) -and (-not (Test-Path -LiteralPath $hklmKey)) -and
        (-not (Test-Path -LiteralPath $hklmWowKey)) -and (-not (Test-Path -LiteralPath $uninst))
    }
    if (-not $done) { Write-Warning '卸载完成等待超时（注册表项或 unins000.exe 仍存在）' }
    Start-Sleep -Milliseconds 600
    return $p.ExitCode
}

function Start-InstalledAppForHealth([int]$Port) {
    $out = Join-Path $logDir "app_$Port.out.log"
    $err = Join-Path $logDir "app_$Port.err.log"
    $p = Start-Process -FilePath (Join-Path $installDir 'PDFStudio.exe') -PassThru `
        -ArgumentList @('--web', '--no-browser', '--port', "$Port") `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $ready = Wait-Until -TimeoutSeconds 90 -Condition {
        if ($p.HasExited) { return $true }
        try {
            $r = Invoke-WebRequest "http://127.0.0.1:$Port/api/health" -UseBasicParsing -TimeoutSec 2
            return ($r.StatusCode -eq 200)
        }
        catch { return $false }
    }
    return [pscustomobject]@{ Process = $p; Ready = ($ready -and -not $p.HasExited); Port = $Port }
}

function Get-AllUninstallKeys {
    $found = @()
    foreach ($k in @($hkcuKey, $hklmKey, $hklmWowKey)) {
        if (Test-Path -LiteralPath $k) { $found += $k }
    }
    return $found
}

function Remove-TestShortcutsSafely {
    # 只删除指向本沙箱安装目录的快捷方式，绝不动用户已有快捷方式。
    foreach ($lnk in @($desktopLnk, (Join-Path $startGroup 'PDF Studio.lnk'), (Join-Path $startGroup '卸载 PDF Studio.lnk'), (Join-Path $startGroup 'Uninstall PDF Studio.lnk'))) {
        if (Test-Path -LiteralPath $lnk) {
            try {
                $info = Get-ShortcutInfo $lnk
                if ($info.Target -and ($info.Target.Replace('/', '\').ToLower().StartsWith($installDir.ToLower()))) {
                    Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue
                }
            }
            catch { }
        }
    }
    if (Test-Path -LiteralPath $startGroup) {
        $remaining = @(Get-ChildItem -LiteralPath $startGroup -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $startGroup -Force -ErrorAction SilentlyContinue }
    }
}

# ---------------------------------------------------------------------------
# 0. 前置检查：干净的系统状态
# ---------------------------------------------------------------------------
Write-Section '0. 前置检查'
if (-not (Test-Path -LiteralPath $SetupPath)) { throw "找不到安装程序：$SetupPath（请先运行 build_installer.ps1）" }
$setupItem = Get-Item -LiteralPath $SetupPath
Write-Host ("安装程序: {0}  ({1:N1} MB)" -f $setupItem.FullName, ($setupItem.Length / 1MB))
$vi = $setupItem.VersionInfo
Write-Host ("VersionInfo: FileVersion={0} ProductVersion={1} ProductName={2} Company={3}" -f $vi.FileVersion, $vi.ProductVersion, $vi.ProductName, $vi.CompanyName)

if (Get-AllUninstallKeys | Where-Object { $_ }) {
    $existing = @(Get-AllUninstallKeys)
    if ($existing.Count -gt 0) { throw "系统中已存在同 AppId 的卸载注册表项，为免影响已有安装，中止沙箱测试：$($existing -join ', ')" }
}
if (Test-Path -LiteralPath $desktopLnk) { throw "桌面已存在 PDF Studio.lnk，为免覆盖已有安装，中止测试。" }
if (Test-Path -LiteralPath $startGroup) { throw "开始菜单已存在 PDF Studio 组，为免覆盖已有安装，中止测试。" }
if (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\PDF Studio')) { throw 'LOCALAPPDATA\Programs\PDF Studio 已存在，中止测试。' }
Write-Host ("LOCALAPPDATA\PDF Studio 测试前已存在: {0}" -f $localHomeExistedBefore)

if (Test-Path -LiteralPath $sandboxRoot) {
    & icacls $installDir /remove:d "$($env:USERNAME)" 2>$null | Out-Null
    Remove-Item -LiteralPath $sandboxRoot -Recurse -Force -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Force -Path $logDir, $sandboxRoot | Out-Null

# 安装/卸载期间不能有开发目录的 PDFStudio 进程占用。
$running = @(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) { throw "当前有 PDFStudio 进程正在运行（PID: $($running.Id -join ', ')），请先关闭后重试。" }

$markerApp = $null
$markerLocal = $null

try {
    # -----------------------------------------------------------------------
    # 1. 静默安装（当前用户 + 自定义目录 + 桌面/开始菜单快捷方式）
    # -----------------------------------------------------------------------
    Write-Section '1. 静默安装（/CURRENTUSER /DIR=<sandbox> /TASKS=desktopicon,startmenuicon）'
    $code = Invoke-Setup -Tasks @('desktopicon', 'startmenuicon') -LogName 'install_1.log'
    Assert-That ($code -eq 0) "安装程序退出码 = 0（实际 $code）"

    $exe = Join-Path $installDir 'PDFStudio.exe'
    $uninst = Join-Path $installDir 'unins000.exe'
    Assert-That (Test-Path -LiteralPath $exe) 'PDFStudio.exe 已安装到自定义目录'
    Assert-That (Test-Path -LiteralPath $uninst) '卸载程序 unins000.exe 存在'
    Assert-That (Test-Path -LiteralPath (Join-Path $installDir '_internal\frontend\index.html')) '前端资源已安装'
    $models = @(Get-ChildItem -LiteralPath (Join-Path $installDir '_internal\rapidocr_onnxruntime\models') -Filter '*.onnx' -ErrorAction SilentlyContinue)
    Assert-That ($models.Count -eq 3) "RapidOCR ONNX 模型已安装（3 个，实际 $($models.Count)）"
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\PDF Studio'))) '未使用默认用户目录（/DIR 生效）'

    $keys = @(Get-AllUninstallKeys)
    Assert-That ($keys.Count -eq 1 -and $keys[0] -eq $hkcuKey) "卸载注册表项在 HKCU（实际：$($keys -join '; ')）"
    if (Test-Path -LiteralPath $hkcuKey) {
        $props = Get-ItemProperty -LiteralPath $hkcuKey
        Assert-That ($props.DisplayName -eq "PDF Studio $Version") "DisplayName = 'PDF Studio $Version'（实际 '$($props.DisplayName)'）"
        Assert-That ($props.DisplayVersion -eq $Version) "DisplayVersion = $Version（实际 '$($props.DisplayVersion)'）"
        Assert-That ($props.Publisher -eq 'Yifan Zhang & Gemini Neon') "Publisher 正确（实际 '$($props.Publisher)'）"
        Assert-That ($props.InstallLocation.TrimEnd('\') -eq $installDir.TrimEnd('\')) "InstallLocation = $installDir（实际 '$($props.InstallLocation)'）"
        Assert-That ([string]$props.UninstallString -match 'unins000\.exe') "UninstallString 指向 unins000.exe"
        Assert-That ([string]$props.QuietUninstallString -match 'unins000\.exe') "QuietUninstallString 存在"
        Assert-That ([string]$props.DisplayIcon -match 'PDFStudio\.exe') "DisplayIcon 指向 PDFStudio.exe（实际 '$($props.DisplayIcon)'）"
        Assert-That ([int]$props.EstimatedSize -gt 100000) "EstimatedSize 已登记（$([int]$props.EstimatedSize) KB）"
        Write-Host ("  注册表摘要: UninstallString='{0}'" -f $props.UninstallString)
        Write-Host ("              QuietUninstallString='{0}'" -f $props.QuietUninstallString)
    }

    Assert-That (Test-Path -LiteralPath $desktopLnk) '桌面快捷方式已创建'
    Assert-That (Test-Path -LiteralPath $startGroup) '开始菜单 PDF Studio 组已创建'
    $startChildren = @(Get-ChildItem -LiteralPath $startGroup -Force -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    Write-Host ("  开始菜单组内文件: {0}" -f ($startChildren -join ', '))
    Assert-That (@($startChildren | Where-Object { $_ -match '^PDF Studio\.lnk$' }).Count -eq 1) '开始菜单含 PDF Studio.lnk'
    Assert-That (@($startChildren | Where-Object { $_ -match '(卸载|Uninstall).*PDF Studio.*\.lnk$|^Uninstall.*\.lnk$' }).Count -ge 1) '开始菜单含 卸载 PDF Studio 快捷方式'
    if (Test-Path -LiteralPath $desktopLnk) {
        $info = Get-ShortcutInfo $desktopLnk
        Assert-That ($info.Target -eq $exe) "桌面快捷方式指向 $exe（实际 $($info.Target)）"
        Assert-That ($info.Icon -match 'PDFStudio\.exe') "桌面快捷方式图标为 PDFStudio.exe（实际 $($info.Icon)）"
    }
    $appLnk = Join-Path $startGroup 'PDF Studio.lnk'
    if (Test-Path -LiteralPath $appLnk) {
        $info = Get-ShortcutInfo $appLnk
        Assert-That ($info.Target -eq $exe) "开始菜单快捷方式指向 PDFStudio.exe（实际 $($info.Target)）"
    }

    # -----------------------------------------------------------------------
    # 2. 运行已安装的主程序：可写安装目录 → 便携数据 {app}\data
    # -----------------------------------------------------------------------
    Write-Section '2. 运行已安装程序（--web --no-browser --port 8798），确认便携数据目录'
    $app = Start-InstalledAppForHealth -Port 8798
    Assert-That $app.Ready '已安装程序 --web 模式在 90 秒内就绪'
    if ($app.Ready) {
        $health = (Invoke-WebRequest 'http://127.0.0.1:8798/api/health' -UseBasicParsing -TimeoutSec 20).Content | ConvertFrom-Json
        Assert-That ($health.status -eq 'ok' -and $health.version -eq $Version) "已安装程序 /api/health 正常（version=$($health.version)）"
        $upd = (Invoke-WebRequest 'http://127.0.0.1:8798/api/update/settings' -UseBasicParsing -TimeoutSec 20).Content | ConvertFrom-Json
        Assert-That ($upd.frozen -is [bool] -and $upd.frozen) '已安装程序 frozen=true'
        Assert-That ($upd.current_version -eq $Version) "已安装程序 current_version=$Version"
        Assert-That ($upd.repo -eq 'zhangyifanscu-dotcom/PDF-Studio') '已安装程序默认更新仓库正确'
    }
    if ($app -and $app.Process -and -not $app.Process.HasExited) {
        Stop-Process -Id $app.Process.Id -Force -ErrorAction SilentlyContinue
        try { [void]$app.Process.WaitForExit(10000) } catch { }
    }
    Start-Sleep -Milliseconds 800
    Assert-That (@(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue).Count -eq 0) '关闭后无 PDFStudio 残留进程'
    $appData = Join-Path $installDir 'data'
    Assert-That (Test-Path -LiteralPath (Join-Path $appData 'outputs')) '可写目录下创建了 {app}\data\outputs（便携数据）'
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $localHome 'data'))) '未使用 LOCALAPPDATA 回退数据目录（安装目录可写）'

    # 写入两组“用户数据”标记，供卸载清理断言使用。
    $markerApp = Join-Path $appData 'outputs\sandbox_keep_marker.txt'
    Set-Content -LiteralPath $markerApp -Value 'PDF Studio sandbox user data' -Encoding UTF8
    $markerLocal = Join-Path $localHome 'data\outputs\sandbox_local_marker.txt'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $markerLocal) | Out-Null
    Set-Content -LiteralPath $markerLocal -Value 'PDF Studio sandbox local fallback data' -Encoding UTF8
    Assert-That ((Test-Path -LiteralPath $markerApp) -and (Test-Path -LiteralPath $markerLocal)) '已写入便携与回退两处数据标记文件'

    # -----------------------------------------------------------------------
    # 3. 卸载（不传 /DELETEDATA）：应保留数据、移除程序与快捷方式/注册表
    # -----------------------------------------------------------------------
    Write-Section '3. 静默卸载（默认保留用户数据）'
    $code = Invoke-Uninstall -LogName 'uninstall_1_keep.log'
    Assert-That ($code -eq 0) "卸载程序退出码 = 0（实际 $code）"
    Assert-That (-not (Test-Path -LiteralPath $exe)) 'PDFStudio.exe 已删除'
    Assert-That (-not (Test-Path -LiteralPath $uninst)) 'unins000.exe 已删除'
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $installDir '_internal'))) '_internal 目录已删除'
    Assert-That (@(Get-AllUninstallKeys).Count -eq 0) '卸载注册表项已移除'
    Assert-That (-not (Test-Path -LiteralPath $desktopLnk)) '桌面快捷方式已移除'
    Assert-That (-not (Test-Path -LiteralPath $startGroup)) '开始菜单组已移除'
    Assert-That (Test-Path -LiteralPath $markerApp) '默认卸载保留了 {app}\data 中的用户数据'
    Assert-That (Test-Path -LiteralPath $markerLocal) '默认卸载保留了 LOCALAPPDATA 回退数据'
    $log1 = Get-Content -LiteralPath (Join-Path $logDir 'uninstall_1_keep.log') -Raw -ErrorAction SilentlyContinue
    Assert-That ($log1 -match 'keeping user data|user data kept') '卸载日志记录了用户数据保留（keeping user data）'

    # -----------------------------------------------------------------------
    # 4. 重新安装到同一目录：数据应保留；随后 /DELETEDATA 卸载应删除两处数据与安装目录
    # -----------------------------------------------------------------------
    Write-Section '4. 重新安装（保留数据）→ 静默卸载并 /DELETEDATA'
    $code = Invoke-Setup -Tasks @('startmenuicon') -LogName 'install_2.log'
    Assert-That ($code -eq 0) "重新安装退出码 = 0（实际 $code）"
    Assert-That (Test-Path -LiteralPath $exe) '重新安装后 PDFStudio.exe 存在'
    Assert-That (Test-Path -LiteralPath $markerApp) '重新安装保留了 {app}\data 中的数据'
    Assert-That (Test-Path -LiteralPath $markerLocal) '重新安装保留了回退数据目录'
    Assert-That (-not (Test-Path -LiteralPath $desktopLnk)) '本次未选 desktopicon → 桌面快捷方式未创建'
    Assert-That (Test-Path -LiteralPath (Join-Path $startGroup 'PDF Studio.lnk')) '本次选了 startmenuicon → 开始菜单快捷方式存在'
    Assert-That (@(Get-AllUninstallKeys).Count -eq 1) '卸载注册表项仍只有一份'

    $code = Invoke-Uninstall -ExtraArgs @('/DELETEDATA') -LogName 'uninstall_2_deletedata.log'
    Assert-That ($code -eq 0) "带 /DELETEDATA 的卸载退出码 = 0（实际 $code）"
    Assert-That (-not (Test-Path -LiteralPath $exe)) '/DELETEDATA 卸载后 PDFStudio.exe 已删除'
    Assert-That (@(Get-AllUninstallKeys).Count -eq 0) '/DELETEDATA 卸载后注册表项已移除'
    Assert-That (-not (Test-Path -LiteralPath $desktopLnk)) '桌面无快捷方式残留'
    Assert-That (-not (Test-Path -LiteralPath $startGroup)) '开始菜单组无残留'
    Assert-That (-not (Test-Path -LiteralPath $localHome)) '/DELETEDATA 卸载后 %LOCALAPPDATA%\PDF Studio 已删除'
    Assert-That (-not (Test-Path -LiteralPath $markerApp)) '/DELETEDATA 卸载后 {app}\data 用户数据已删除'
    $installDirStillExists = Test-Path -LiteralPath $installDir
    Assert-That (-not $installDirStillExists) ("/DELETEDATA 卸载后安装目录已整体清理（仍存在：{0}）" -f $installDirStillExists)
    $log2 = Get-Content -LiteralPath (Join-Path $logDir 'uninstall_2_deletedata.log') -Raw -ErrorAction SilentlyContinue
    Assert-That ($log2 -match 'user data removal finished|removed user data directory') '卸载日志记录了用户数据删除'
}
finally {
    Write-Section '清理测试痕迹（finally）'
    try {
        # 1) 如有残留卸载程序，先以 /DELETEDATA 卸载。
        $uninst = Join-Path $installDir 'unins000.exe'
        if (Test-Path -LiteralPath $uninst) {
            $p = Start-Process -FilePath $uninst -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/DELETEDATA') -PassThru -Wait -ErrorAction SilentlyContinue
            [void](Wait-Until -TimeoutSeconds 120 -Condition { -not (Test-Path -LiteralPath $hkcuKey) -and -not (Test-Path -LiteralPath $uninst) })
        }
        # 2) 清掉可能残留的沙箱专用注册表卸载项（只删本 AppId）。
        foreach ($k in @($hkcuKey, $hklmKey, $hklmWowKey)) {
            if (Test-Path -LiteralPath $k) { Remove-Item -LiteralPath $k -Recurse -Force -ErrorAction SilentlyContinue }
        }
        # 3) 只清理指向沙箱目录的快捷方式。
        Remove-TestShortcutsSafely
        # 4) 清理沙箱目录与（测试前不存在的）LOCALAPPDATA 回退目录。
        if (-not $KeepLogs) { Remove-Item -LiteralPath $sandboxRoot -Recurse -Force -ErrorAction SilentlyContinue }
        if (-not $localHomeExistedBefore -and (Test-Path -LiteralPath $localHome)) {
            Remove-Item -LiteralPath $localHome -Recurse -Force -ErrorAction SilentlyContinue
            Write-Host '已清理测试创建的 LOCALAPPDATA\PDF Studio'
        }
    }
    catch { Write-Warning "清理过程出现异常：$($_.Exception.Message)" }

    $residual = @(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue)
    if ($residual.Count -gt 0) {
        foreach ($r in $residual) { try { Stop-Process -Id $r.Id -Force -ErrorAction SilentlyContinue } catch { } }
        Start-Sleep -Milliseconds 800
        $residual = @(Get-Process -Name 'PDFStudio' -ErrorAction SilentlyContinue)
    }
    $summary = @(
        $residual.Count, (Test-Path -LiteralPath $hkcuKey), (Test-Path -LiteralPath $desktopLnk),
        (Test-Path -LiteralPath $startGroup), (Test-Path -LiteralPath $sandboxRoot), (Test-Path -LiteralPath $localHome)
    )
    Write-Host ("最终残留: PDFStudio 进程={0}; HKCU卸载项={1}; 桌面快捷方式={2}; 开始菜单组={3}; 沙箱目录={4}; LOCALAPPDATA回退目录={5}" -f $summary[0], $summary[1], $summary[2], $summary[3], $summary[4], $summary[5])
}

Write-Host ''
Write-Host ('=' * 70)
if ($script:Failures.Count -eq 0) {
    Write-Host ("沙箱安装/卸载验证全部通过：{0} 项断言" -f $script:PassCount) -ForegroundColor Green
    exit 0
}
else {
    Write-Host ("沙箱验证失败：{0} 项通过，{1} 项失败" -f $script:PassCount, $script:Failures.Count) -ForegroundColor Red
    foreach ($f in $script:Failures) { Write-Host ("  - " + $f) -ForegroundColor Red }
    exit 1
}
