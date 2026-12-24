# installer/third_party

## ChineseSimplified.isl

Inno Setup 6 的官方简体中文语言文件（由社区译者 Zhenghan Yang / Kira 维护，随
`jrsoftware/issrc` 官方仓库分发；文件头注明适用于 Inno Setup 6.5.0+ 消息）。

- 来源：<https://github.com/jrsoftware/issrc/blob/main/Files/Languages/ChineseSimplified.isl>
- 直接下载地址：<https://raw.githubusercontent.com/jrsoftware/issrc/main/Files/Languages/ChineseSimplified.isl>
- 获取日期：2026-12-24（21,516 字节，296 个消息键，与 Inno Setup 6.7.3 的 `Default.isl` 键集一致）
- 用途：`installer/pdf_studio.iss` 的 `[Languages]` 通过
  `MessagesFile: "third_party\ChineseSimplified.isl"` 引用；Inno Setup 6 安装包本身
  不内置简体中文界面文案。

升级 Inno Setup 后若编译提示缺少消息键，请重新获取最新版该文件：

```powershell
.\installer\build_installer.ps1 -ForceDownloadLanguage
```

英文界面使用 Inno Setup 自带的 `compiler:Default.isl`。翻译文件版权归其作者与
Inno Setup 项目所有，按上游许可分发。
