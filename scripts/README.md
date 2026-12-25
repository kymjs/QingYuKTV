# 本地脚本

双击即可运行。Windows 优先用 `.bat`；也可以运行 `.ps1`。

| 用途 | Windows |
|---|---|
| 本机启动 Node 服务 | `start.bat` / `start.ps1` |
| 安装伴奏分离环境 | `setup-separator.bat` / `setup-separator.ps1` |
| 打包电视可用 APK | `build-tv-apk.bat` / `build-tv-apk.ps1` |

启动前请确认本机已安装：

- Node.js 20 或更高版本
- ffmpeg（同时需要 `ffmpeg` 和 `ffprobe` 在 PATH 里）

启动完成后访问 `http://127.0.0.1:8083/tv/`。  
APK 输出到 `dist/junyao-ktv-tv.apk`，安装后首次打开填写服务器地址，例如 `http://局域网IP:8083/tv`。

终端里如果不想停住等待回车，可先设置环境变量 `JUNYAO_NO_PAUSE=1`。
