# Cuewise 字幕匠桌面预览版

解压后在 Windows x64 上打开 Cuewise.exe。Mac 请按芯片选择 Apple Silicon 或 Intel，打开 Cuewise.app。Mac 版面向 macOS 13 及以上版本。这些是未签名的测试构建，尚未在 Windows 或 macOS 真机验证，系统可能阻止运行。如遇拦截，请使用网页版或浏览器的安装功能。请保留系统安全设置。

程序使用本机 Chrome 或 Edge 的独立应用窗口，也可以在默认浏览器打开。仅监听本机 127.0.0.1:38647。关闭窗口后，空闲约十分钟退出。项目保存在浏览器的本机存储，清理浏览器数据可能丢失进度，建议导出成品。

字幕整理、预览和导出可以断网完成。云翻译需要网络，按选择向 cuewise.dpdns.org 的翻译接口发送字幕文本和 API Key。语音识别需自行运行 whisper.cpp server，地址为 127.0.0.1:8080。本地翻译需运行 Ollama（11434）或 LM Studio（1234）的 OpenAI 兼容服务，填写本机已安装的模型名称。未附带模型或 API 额度。只在明确启动翻译或语音识别时处理相应数据。视频预览不上传文件。

开发者构建方式：使用锁文件安装 npm 依赖，执行 npm run build，在本地端口启动 Wrangler 的 dist/server/wrangler.json。确保 PATH 中包含 Go 1.25 或更高版本，仓库根目录存在 tmp 目录。运行 python3 desktop/build.py 端口 输出目录。构建包含 11 个界面的预渲染页面，不包含项目数据或密钥。
