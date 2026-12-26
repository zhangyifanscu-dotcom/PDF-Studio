; ============================================================================
;  PDF Studio · Windows 安装程序（Inno Setup 6）
; ----------------------------------------------------------------------------
;  · 默认「仅为我安装」到 %LOCALAPPDATA%\Programs\PDF Studio（无需管理员权限 / 不弹 UAC）
;    用户也可在安装模式对话框中选择「为所有用户安装」（写入 Program Files，需要管理员）
;  · 内置标准卸载程序 unins000.exe，自动注册到 Windows「设置 → 应用 / 控制面板」
;  · 升级安装会沿用上一次的安装目录（UsePreviousAppDir），由 Restart Manager 自动关闭
;    正在运行的 PDF Studio，数据目录（data\）不会被覆盖，可无缝承接 GitHub 自动更新
;    下载的 Release 安装包（PDFStudio-Setup-<version>.exe）
;  · 卸载过程中可选择是否一并删除本地用户数据目录（在删除程序文件之前询问，
;    这样同意删除后 Inno Setup 能继续把空的安装目录一并清理掉）：
;      {app}\data                         （可写安装目录下的便携数据）
;      %LOCALAPPDATA%\PDF Studio\data     （安装目录不可写时的回退数据）
;    交互式卸载会询问（默认「否」= 保留）；静默卸载默认保留，可显式传
;    /DELETEDATA 删除，或 /KEEPDATA 显式保留。
;
;  编译（推荐通过 installer\build_installer.ps1 自动传入版本号）：
;    ISCC.exe /DMyAppVersion=1.0.1 /DMyAppVersionQuad=1.0.1.0 installer\pdf_studio.iss
;  产物：dist\PDFStudio-Setup-<MyAppVersion>.exe
; ============================================================================

#define MyAppName "PDF Studio"
#ifndef MyAppVersion
  #define MyAppVersion "1.0.3"
#endif
#ifndef MyAppVersionQuad
  #define MyAppVersionQuad "1.0.3.0"
#endif
#define MyAppExeName "PDFStudio.exe"
#define MyAppPublisher "Yifan Zhang & Gemini Neon"
#define MyAppURL "https://github.com/zhangyifanscu-dotcom/PDF-Studio"
#define MyAppId "{{6777E81B-05C9-4824-870F-1BD99AD232E7}"

[Setup]
; AppId 固定不变，升级安装 / 卸载识别依赖它；请勿修改。
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
AppCopyright=Copyright (C) 2026 {#MyAppPublisher}
AppComments=全能 PDF 转换与阅读器：阅读、Word/PPT 互转、图片合 PDF、PDF 转长图、本地 OCR 与 AI 助手
VersionInfoVersion={#MyAppVersionQuad}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} 安装程序
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}
VersionInfoCopyright=Copyright (C) 2026 {#MyAppPublisher}

; 默认当前用户安装：{autopf} 在非管理员模式下解析为 %LOCALAPPDATA%\Programs
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableDirPage=auto
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
UsePreviousGroup=yes
UsePreviousTasks=yes

; 默认 lowest（免 UAC）；通过安装模式对话框允许用户选择“为所有用户安装”。
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog

; 仅支持 64 位 Windows 10 1809+ / Windows 11。
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763

; 升级时自动关闭占用待更新文件的 PDF Studio（Restart Manager）；
; 不在结束后自动重启旧实例，改由“安装完成后立即运行”任务启动新版本。
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll,*.pyd
RestartApplications=no
; 与 app.py 中 Windows 单实例互斥体同名：安装 / 卸载前检测运行中的 PDF Studio 并提示先关闭，
; 避免文件被占用导致覆盖安装失败。
AppMutex=Local\PDFStudio_SingleInstance_Mutex

OutputDir=..\dist
OutputBaseFilename=PDFStudio-Setup-{#MyAppVersion}
SetupIconFile=..\assets\pdf_studio.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName} {#MyAppVersion}
Uninstallable=yes

Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=1
WizardStyle=modern
AllowNoIcons=yes
ShowLanguageDialog=auto

[Languages]
Name: "chinesesimplified"; MessagesFile: "third_party\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
chinesesimplified.CreateStartMenuIcon=创建开始菜单快捷方式(&S)
english.CreateStartMenuIcon=Create a Start Menu shortcut
chinesesimplified.LaunchAfterInstall=安装完成后立即运行 PDF Studio(&R)
english.LaunchAfterInstall=Launch PDF Studio after installation
chinesesimplified.AfterInstallGroup=安装完成后：
english.AfterInstallGroup=After installation:
chinesesimplified.AppComment=全能 PDF 转换与阅读器
english.AppComment=All-in-one PDF converter & reader
chinesesimplified.DataPromptQuestion=是否同时删除 PDF Studio 的本地用户数据目录？
english.DataPromptQuestion=Do you also want to delete PDF Studio's local user data folders?
chinesesimplified.DataPromptDetails=以下目录将被永久删除（包含转换记录、输出文件、OCR 临时文件、AI 设置与 API Key 等）：
english.DataPromptDetails=The following folders will be permanently deleted (conversion history, output files, OCR temp files, AI settings and API keys):
chinesesimplified.DataPromptKeepHint=选择“否”将保留这些数据，重新安装 PDF Studio 后可继续使用。
english.DataPromptKeepHint=Choose No to keep this data for a future reinstall.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startmenuicon"; Description: "{cm:CreateStartMenuIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce
Name: "runapp"; Description: "{cm:LaunchAfterInstall}"; GroupDescription: "{cm:AfterInstallGroup}"; Flags: checkedonce

[Files]
; dist\PDFStudio 整体安装到 {app}：PDFStudio.exe + _internal\（Python 运行时、模型与 DLL）。
; 排除可能由本地冒烟测试产生的运行时数据，避免把开发机数据带入安装包；
; 升级安装时不会删除目标目录中已有的 data\。
Source: "..\dist\PDFStudio\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "data\*,*.log,*.pdb,__pycache__\*"

[Icons]
; 开始菜单快捷方式（可选任务 startmenuicon）
Name: "{autoprograms}\{#MyAppName}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "{cm:AppComment}"; Tasks: startmenuicon
Name: "{autoprograms}\{#MyAppName}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "{cm:UninstallProgram,{#MyAppName}}"; Tasks: startmenuicon
; 桌面快捷方式（可选任务 desktopicon，默认未勾选）
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "{cm:AppComment}"; Tasks: desktopicon

[Registry]
; 注册为 .pdf 的“打开方式”候选（每用户安装写 HKCU\Software\Classes，所有用户安装写 HKLM）。
; 这样资源管理器“打开方式 / 选择其他应用”能识别名称与图标，并把文件路径以 "%1" 传给程序；
; app.py 会读取该位置参数并在阅读器中直接打开文档。卸载时 uninsdeletekey 自动清理。
Root: HKA; Subkey: "Software\Classes\Applications\PDFStudio.exe"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "PDF Studio"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Applications\PDFStudio.exe\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\PDFStudio.exe,0"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Applications\PDFStudio.exe\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\PDFStudio.exe"" ""%1"""; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Applications\PDFStudio.exe\SupportedTypes"; ValueType: string; ValueName: ".pdf"; ValueData: ""; Flags: uninsdeletekey

[Run]
; 安装完成后立即运行（可选任务 runapp；runasoriginaluser 避免以管理员身份启动）。
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchAfterInstall}"; Flags: nowait skipifsilent runasoriginaluser; Tasks: runapp

[UninstallDelete]
; 说明：data\ 目录不写死在这里 —— 卸载时会询问用户是否删除（见 [Code]）。
; 仅清理 Python 运行时可能产生的缓存目录（若存在）。
Type: filesandordirs; Name: "{app}\_internal\__pycache__"

[Code]
const
  CAppDataDir = '{app}\data';
  CLocalHomeDir = '{localappdata}\PDF Studio';
  CLocalDataDir = '{localappdata}\PDF Studio\data';

var
  // 本次卸载是否已删除用户数据（决定 usPostUninstall 时是否补删空的安装目录）。
  GUserDataDeleted: Boolean;

// 在安装程序与卸载程序的命令行中查找精确匹配的参数（大小写不敏感）。
function CommandLineParamExists(const Param: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
  begin
    if CompareText(ParamStr(I), Param) = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

procedure RemoveUserDataDirectory(const Directory: String);
begin
  if DirExists(Directory) then
  begin
    if DelTree(Directory, True, True, True) then
      Log('PDF Studio: removed user data directory ' + Directory)
    else
      Log('PDF Studio: failed to fully remove user data directory ' + Directory);
  end;
end;

procedure RemoveAllUserData();
var
  LocalHome: String;
begin
  // 1) 可写安装目录下的便携数据：{app}\data
  RemoveUserDataDirectory(ExpandConstant(CAppDataDir));
  // 2) 安装目录只读时的回退数据：%LOCALAPPDATA%\PDF Studio\data
  LocalHome := ExpandConstant(CLocalHomeDir);
  RemoveUserDataDirectory(ExpandConstant(CLocalDataDir));
  // 若 %LOCALAPPDATA%\PDF Studio 已空则一并移除（非空时 RemoveDir 安全失败）。
  RemoveDir(LocalHome);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDataDir: String;
  LocalDataDir: String;
  Text: String;
  ShouldRemove: Boolean;
begin
  // 在删除程序文件之前询问 / 删除数据：这样 Inno Setup 后续清理文件时
  // 能尽量在第一次清理时就移除空目录。
  if CurUninstallStep = usUninstall then
  begin
    AppDataDir := ExpandConstant(CAppDataDir);
    LocalDataDir := ExpandConstant(CLocalDataDir);
    if (not DirExists(AppDataDir)) and (not DirExists(LocalDataDir)) then
      Exit;

    ShouldRemove := False;
    if CommandLineParamExists('/DELETEDATA') then
    begin
      ShouldRemove := True;
    end
    else if CommandLineParamExists('/KEEPDATA') then
    begin
      ShouldRemove := False;
    end
    else if UninstallSilent() then
    begin
      // 静默卸载默认保留用户数据，避免自动化场景误删；需要删除时显式传 /DELETEDATA。
      Log('PDF Studio: silent uninstall without /DELETEDATA; keeping user data.');
      Exit;
    end
    else
    begin
      Text := CustomMessage('DataPromptQuestion') + #13#10#13#10 +
              CustomMessage('DataPromptDetails') + #13#10;
      if DirExists(AppDataDir) then
        Text := Text + '  ' + AppDataDir + #13#10;
      if DirExists(LocalDataDir) then
        Text := Text + '  ' + LocalDataDir + #13#10;
      Text := Text + #13#10 + CustomMessage('DataPromptKeepHint');
      // 默认按钮为“否”：直接回车 / 误触不会删除数据。
      ShouldRemove := MsgBox(Text, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
    end;

    if ShouldRemove then
    begin
      RemoveAllUserData();
      GUserDataDeleted := True;
      Log('PDF Studio: user data removal finished.');
    end
    else
      Log('PDF Studio: user data kept.');
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    // 数据在 usUninstall 阶段删除后 {app} 才变空，而 Inno Setup 的自动目录清理
    // 此时已经结束，因此这里补一次移除，确保卸载后不留下空的安装目录。
    if GUserDataDeleted then
    begin
      if RemoveDir(ExpandConstant('{app}')) then
        Log('PDF Studio: removed empty installation directory ' + ExpandConstant('{app}'))
      else
        Log('PDF Studio: installation directory not removed (non-empty or in use): ' + ExpandConstant('{app}'));
    end;
  end
end;
