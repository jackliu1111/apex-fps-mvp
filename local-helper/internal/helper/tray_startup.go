package helper

// startupTrayBalloon returns the non-blocking startup notification copy shown
// when the desktop helper registers its system tray icon.
func startupTrayBalloon(watchEnabled bool, folder string) (title, body string) {
	if !watchEnabled {
		return "Apex 桌面助手已启动", "点击右下角托盘图标选择录像监听目录或打开本地选片。"
	}
	name := trayName(folder)
	if name == "" {
		return "Apex 桌面助手已在后台运行", "正在监听录像目录，点击托盘图标可查看录像或打开复盘房。"
	}
	return "Apex 桌面助手已在后台运行", "正在监听录像目录（" + name + "），点击托盘图标可查看录像或打开复盘房。"
}
