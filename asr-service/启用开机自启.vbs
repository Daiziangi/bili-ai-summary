' 一键启用开机自启：把 启动服务.vbs 的快捷方式放进当前用户的「启动」文件夹（不弹黑窗、无需管理员）
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
startup = sh.SpecialFolders("Startup")
Set lnk = sh.CreateShortcut(startup & "\bili-asr-service.lnk")
lnk.TargetPath = """" & base & "\启动服务.vbs"""
lnk.WorkingDirectory = base
lnk.Description = "B站 AI 总结 - 本地语音转写服务"
lnk.Save
MsgBox "已启用开机自启（重启后生效）。取消自启：删除启动文件夹里的 bili-asr-service 快捷方式。", 64, "ASR 服务"
