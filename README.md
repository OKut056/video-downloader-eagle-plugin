# Video Downloader for Eagle

将网络视频或音频直接下载并导入 [Eagle](https://eagle.cool/) 素材库。插件使用 [yt-dlp](https://github.com/yt-dlp/yt-dlp)，支持 YouTube、Vimeo、X/Twitter、TikTok 以及 yt-dlp 可解析的 1000+ 网站。

这是 [Karasuda9/video-downloader-eagle-plugin](https://github.com/Karasuda9/video-downloader-eagle-plugin) 的个人维护 fork，由 `OKut056` 在原项目基础上继续维护和增强。

当前版本：`3.1.3`

[下载插件 ZIP](https://github.com/OKut056/video-downloader-eagle-plugin/releases/latest/download/Video-Downloader-Eagle.zip) · [版本发布记录](https://github.com/OKut056/video-downloader-eagle-plugin/releases) · [开发文档](#开发与维护)

## 本 fork 的增强

- 增强 X/Twitter 图片与视频下载，支持常规解析失败后的可信回退。
- 只接受受信任的 X 媒体 CDN，降低下载到错误内容的风险。
- X 图片自动请求原始尺寸，改善图片帖下载质量。
- X 图片原始尺寸请求遇到服务器错误时，可回退到同一张图片的大图版本。
- 根据作者、账号、帖子内容和发布时间生成更清晰的文件名。
- 保留图片和视频名称中的英文句点。直链视频从 URL 取名时只移除最末尾的文件扩展名。
- 改进媒体类型判断，避免把网页、JSON、缩略图或损坏文件当成视频导入。
- 加强限流、网络故障、鉴权失败、过期 Cookie 和失败重试处理。
- 改进 Smart Sort、历史记录、缩略图缓存和重复链接识别。
- `main` 新增简体中文和 English 切换。已发布的 ZIP 以对应版本标签为准。

## 功能

- MP4 视频与 MP3 音频下载。
- 多档画质、码率限制和并发下载。
- 播放列表识别与批量入队。
- 剪贴板监听与可选自动下载。
- 下载队列持久化、取消、失败重试和重新入队。
- 下载历史搜索、筛选、缩略图缓存和重复记录合并。
- 自动获取预览图，并可修复 Eagle 素材缺失的缩略图。
- 自定义文件名、标签和 Eagle 目标文件夹。
- 请求英文字幕与 YouTube SponsorBlock 后处理。
- 浏览器 Cookie、Netscape Cookie 文件和登录会话支持。
- Smart Sort 根据来源、历史选择和 Eagle 文件夹结构推荐分类。
- 可选 Gemini AI：自动标签、标题清理、智能重命名、注释和素材库分析。
- 下载统计、代理设置、通知和多主题界面。
- 可选 Discord / Telegram Bot Sync。

## 安装

1. 在 [GitHub Releases](https://github.com/OKut056/video-downloader-eagle-plugin/releases/latest) 的 **Assets** 下载 `Video-Downloader-Eagle.zip`。
2. 解压 ZIP。
3. 在 Eagle 的本地插件/开发者插件功能中加载解压后的目录。
4. 打开 `Video Downloader - dev`。
5. 首次启动时，按界面提示自动安装 yt-dlp、Deno 和 FFmpeg。

插件运行文件已经完整包含在仓库中。yt-dlp、Deno 和 FFmpeg 是外部工具，由插件首次启动时下载，不属于缺失源码。

## 使用

1. 复制或粘贴视频链接。
2. 选择视频/音频格式、画质、文件夹和标签。
3. 加入下载队列。
4. 下载完成后，媒体会自动导入当前 Eagle 素材库。

从 `main` 加载的插件可在 **Settings → General → Language** 切换简体中文和 English。切换立即生效，下次启动会恢复上次选择。

### 自动化

| 功能 | 实际行为 |
| --- | --- |
| 监听剪贴板 | 插件打开期间每 500 毫秒检查一次剪贴板，识别新复制的视频链接并填入下载框。 |
| 自动下载 | 沿用剪贴板监听，自动获取视频信息并入队。遇到素材库或历史记录中的重复项时，仍可能提示确认。 |
| 模糊敏感内容 | 结合标题、站点等线索和本地缩略图分类，模糊队列与下载记录中的标题及封面。点击条目可查看。 |
| SponsorBlock | 由 yt-dlp 按社区标注的时间段调用 FFmpeg 剪辑 YouTube 下载。具体能剪掉哪些内容，取决于该视频已有的标注。 |
| 下载字幕 | 通过 yt-dlp 请求英文字幕，包括可用的自动字幕。独立字幕文件在临时下载目录生成，当前导入流程只把媒体文件带入 Eagle。 |

### 登录验证

受限、私密或需要账号的网站，可在 **设置 → 高级 → 登录验证** 选择浏览器 Cookie 或一个 Netscape Cookie 文件。域名列表用于控制哪些站点尝试使用浏览器 Cookie。下载任务上的登录窗口可另按站点保存登录会话。

为多个网站分别指定 Cookie 文件，并按链接自动选择，是待开发功能。详见 [按站点配置 Cookies](docs/REQ-AUTO-COOKIE-ROUTING.md)。

### 下载组件

- **yt-dlp** 会在启动时按间隔检查更新，遇到重复的 YouTube 解析失败也会触发检查。检测到新版本时会弹窗，确认后更新插件管理的副本。
- **Deno** 用于 YouTube 下载。当前插件要求 Deno 2.0 或以上。
- **FFmpeg** 用于合并音视频、转码和 SponsorBlock 剪辑。插件优先使用 Eagle 官方 FFmpeg 组件，再查找插件管理的副本和系统 PATH。

请仅下载你有权保存的内容，并遵守所在地法律以及对应网站的服务条款。

## 运行结构

```text
manifest.json                Eagle 插件清单
index.html                   插件界面
styles.css                   界面样式与主题
script.js                    队列、设置、历史和 Eagle 交互
logo.png                     插件图标
modules/                     下载、解析、认证、安装与智能整理模块
```

## 开发与维护

提交、推送和 PR 的目标均为 [OKut056/video-downloader-eagle-plugin](https://github.com/OKut056/video-downloader-eagle-plugin)。本地开发仓库使用 `fork` 远程推送，`origin` 用于读取原作者仓库。

- `main` 保存源码、测试和文档。可安装的插件包在 GitHub Releases 发布。
- [项目结构](docs/ARCHITECTURE.md) · [测试清单](docs/TESTING.md) · [Cookie 路由说明](docs/REQ-AUTO-COOKIE-ROUTING.md) · [开发与发布约定](AGENTS.md)

## 上游与许可证

- 上游项目：[Karasuda9/video-downloader-eagle-plugin](https://github.com/Karasuda9/video-downloader-eagle-plugin)
- 下载引擎：[yt-dlp](https://github.com/yt-dlp/yt-dlp)
- 素材管理：[Eagle](https://eagle.cool/)

本项目沿用 MIT License，并保留原作者版权声明。完整内容见 [LICENSE](LICENSE)。
