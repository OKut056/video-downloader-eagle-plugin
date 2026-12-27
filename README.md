# Video Downloader for Eagle

将网络视频或音频直接下载并导入 [Eagle](https://eagle.cool/) 素材库。插件使用 [yt-dlp](https://github.com/yt-dlp/yt-dlp)，支持 YouTube、Vimeo、X/Twitter、TikTok 以及 yt-dlp 可解析的 1000+ 网站。

这是 [Karasuda9/video-downloader-eagle-plugin](https://github.com/Karasuda9/video-downloader-eagle-plugin) 的个人维护 fork，由 `OKut056` 在原项目基础上继续维护和增强。

当前版本：`3.1.1`

[下载插件 ZIP](https://github.com/OKut056/video-downloader-eagle-plugin/archive/refs/heads/main.zip) · [安装步骤](#安装) · [开发源码与文档](https://github.com/OKut056/video-downloader-eagle-plugin/tree/codex/video-downloader-clean-upload#readme)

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

## 功能

- MP4 视频与 MP3 音频下载。
- 多档画质、码率限制和并发下载。
- 播放列表识别与批量入队。
- 剪贴板监听与可选自动下载。
- 下载队列持久化、取消、失败重试和重新入队。
- 下载历史搜索、筛选、缩略图缓存和重复记录合并。
- 自动获取预览图，并可修复 Eagle 素材缺失的缩略图。
- 自定义文件名、标签和 Eagle 目标文件夹。
- 英文字幕下载与 YouTube SponsorBlock 后处理。
- 浏览器 Cookie、Netscape Cookie 文件和登录会话支持。
- Smart Sort 根据来源、历史选择和 Eagle 文件夹结构推荐分类。
- 可选 Gemini AI：自动标签、标题清理、智能重命名、注释和素材库分析。
- 下载统计、代理设置、通知和多主题界面。
- 可选 Discord / Telegram Bot Sync。

## 安装

1. [下载插件 ZIP](https://github.com/OKut056/video-downloader-eagle-plugin/archive/refs/heads/main.zip)。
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

受限、私密或需要账号的网站，可在设置中选择浏览器 Cookie、Cookie 文件或登录会话。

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

## 维护与发布

提交、推送和 PR 的目标均为 [OKut056/video-downloader-eagle-plugin](https://github.com/OKut056/video-downloader-eagle-plugin)。本地开发仓库使用 `fork` 远程推送，`origin` 用于读取原作者仓库。

- [`main`](https://github.com/OKut056/video-downloader-eagle-plugin/tree/main) 提供可直接安装的插件。
- [`codex/video-downloader-clean-upload`](https://github.com/OKut056/video-downloader-eagle-plugin/tree/codex/video-downloader-clean-upload) 保存开发源码、测试和开发文档，包括 [Cookie 路由说明](https://github.com/OKut056/video-downloader-eagle-plugin/blob/codex/video-downloader-clean-upload/docs/REQ-AUTO-COOKIE-ROUTING.md)。

## 上游与许可证

- 上游项目：[Karasuda9/video-downloader-eagle-plugin](https://github.com/Karasuda9/video-downloader-eagle-plugin)
- 下载引擎：[yt-dlp](https://github.com/yt-dlp/yt-dlp)
- 素材管理：[Eagle](https://eagle.cool/)

本项目沿用 MIT License，并保留原作者版权声明。完整内容见 [LICENSE](LICENSE)。
