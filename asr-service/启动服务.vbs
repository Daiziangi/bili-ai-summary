' 手动启动 ASR 转写服务（隐藏窗口；停止用 停止服务.bat；日志 service.log）
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(base & "\.venv\Scripts\python.exe") Then
  MsgBox "未找到虚拟环境，请先运行 安装依赖.bat", 16, "ASR 服务"
  WScript.Quit 1
End If
sh.Run """" & base & "\start_core.bat""", 0, False
