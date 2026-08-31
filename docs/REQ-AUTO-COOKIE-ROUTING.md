# 按网站自动选择 Cookie：功能需求与交接说明

## 1. 文档目的

本文用于把“下载时根据 URL 自动选择对应 Cookie 文件”的需求交接给后续对话或开发者。

本文只基于当前 clean-upload 分支的源码结构和本次需求编写，不依赖项目中的其他 Markdown 说明文档。

当前代码基线：

- 分支：`codex/video-downloader-clean-upload`
- 目标功能：为不同网站配置不同 Cookie 文件，并在下载时自动路由到正确的 Cookie 文件。
- 本次只定义需求和实现边界，不包含功能代码实现。

## 2. 用户需求

用户会提前准备多个 Cookie 文件，例如：

```text
D:/cookies/x.txt
D:/cookies/youtube.txt
```

下载时，程序根据 URL 自动选择 Cookie：

```text
x.com 或 twitter.com      -> x.txt
twimg.com                 -> x.txt
youtube.com 或 youtu.be   -> youtube.txt
```

原因是同一个网站可能使用多个域名提供页面、图片、视频或 CDN 内容。例如 X 可能出现：

- `x.com`
- `twitter.com`
- `video.twimg.com`
- `pbs.twimg.com`

这些域名应归属于同一个 Cookie Profile：`x`。

## 3. 当前代码现状

当前代码已经支持 Cookie，但仍然是“全局单一来源”模式：

- `script.js` 中的 `settings` 只有一组全局 Cookie 配置：
  - `cookieMethod`
  - `cookieBrowser`
  - `cookiesPath`
- `modules/download-engine.js` 中的 `addCookieArgs()` 会把全局 Cookie 添加到 yt-dlp 参数。
- `buildBaseYtDlpArgs()` 已支持通过 `opts.cookieArgs` 或 `opts.cookiesPath` 传入本次下载专用 Cookie。
- `modules/cookie-source-resolver.js` 已有 URL 相关 Cookie 解析逻辑，但当前自动检测主要针对 YouTube 浏览器 Cookie。
- `modules/session-store.js` 已支持按网站保存会话 Cookie。
- Headless 提取流程也会读取现有的全局浏览器 Cookie或 Cookie 文件。

因此，本功能不需要重写下载系统，主要是在现有 Cookie 解析层增加“Profile 路由”，并让下载、预览、Headless fallback 共用解析结果。

## 4. 功能目标

### 4.1 必须实现

1. 支持配置多个 Cookie Profile。
2. 每个 Profile 至少包含：名称、Cookie 文件路径、域名列表、启用状态。
3. 根据下载 URL 的 hostname 自动匹配 Profile。
4. 支持一个网站对应多个域名。
5. 支持 X 的页面域名和媒体/CDN 域名映射到同一个 Profile。
6. 匹配成功后，仅把对应 Cookie 传给当前任务的 yt-dlp。
7. 同时下载多个不同网站时，每个任务使用自己的 Cookie，不互相污染。
8. 未匹配到 Profile 时，继续兼容现有全局 Cookie 配置。
9. Cookie 文件不存在、不可读或格式异常时，不应导致插件崩溃。
10. 日志不得输出 Cookie 内容、完整 Cookie 文件内容或敏感认证值。

### 4.2 建议实现

1. 支持域名标准化：去除协议、端口、路径、查询参数、Fragment、前导 `www.`。
2. 支持子域名匹配，例如 `video.twimg.com` 匹配 `twimg.com`。
3. 多个规则都匹配时，使用更具体的最长域名匹配。
4. 支持 Profile 启用/禁用。
5. 下载前记录“命中的 Profile 名称和域名”，但不记录 Cookie 内容。
6. 设置界面提供“测试 Cookie 文件”或“检查文件存在性”能力。
7. 在下载失败重试时沿用第一次选中的 Profile，不因重试改变 Cookie 来源。

## 5. 建议数据结构

在现有 `settings` 中新增配置，字段名称可以调整，但语义应保持一致：

```js
cookieProfiles: [
  {
    id: 'x',
    name: 'X',
    cookiesPath: 'D:/cookies/x.txt',
    domains: [
      'x.com',
      'twitter.com',
      'twimg.com',
      'pbs.twimg.com'
    ],
    enabled: true,
    priority: 0
  },
  {
    id: 'youtube',
    name: 'YouTube',
    cookiesPath: 'D:/cookies/youtube.txt',
    domains: [
      'youtube.com',
      'youtu.be'
    ],
    enabled: true,
    priority: 0
  }
]
```

可选的解析结果结构：

```js
{
  profileId: 'x',
  profileName: 'X',
  cookiesPath: 'D:/cookies/x.txt',
  matchedDomain: 'twimg.com',
  source: 'profile-file'
}
```

不建议把 Cookie 内容读入设置文件，也不建议把 Cookie 内容写入日志。

## 6. 域名匹配规则

### 6.1 标准化

输入可以是完整 URL，也可以是 hostname。解析器应：

1. 使用 `URL` 解析完整 URL。
2. 转小写。
3. 去掉末尾的 `.`。
4. 去掉前导 `www.`，但保留实际业务域名。
5. 只使用 hostname，不把路径、查询参数和 Fragment 参与匹配。

示例：

```text
https://www.X.com/user/status/123?share=1 -> x.com
https://video.twimg.com/ext_tw_video/123   -> video.twimg.com
```

### 6.2 匹配优先级

建议顺序：

1. 完全匹配：`x.com` 匹配 `x.com`。
2. 子域名匹配：`video.twimg.com` 匹配 `twimg.com`。
3. 多个规则命中时，最长域名优先。
4. 同一域名多个 Profile 命中时，使用更高 `priority`。
5. 仍然相同则使用配置顺序靠前者，并记录警告。

必须避免简单的 `hostname.includes('x.com')`，否则可能把无关域名误判为 X。

推荐的安全判断：

```js
host === domain || host.endsWith('.' + domain)
```

### 6.3 未匹配行为

按以下顺序处理：

1. 使用匹配到的 Cookie Profile。
2. 没有匹配 Profile 时，使用当前旧版全局 `cookiesPath` 或浏览器 Cookie。
3. 没有任何 Cookie 配置时，不添加 Cookie 参数。

这个顺序用于保持旧用户设置兼容。

## 7. 下载流程要求

建议在 `modules/download-engine.js` 中形成统一流程：

```text
收到 queueItem.url
        ↓
解析 hostname
        ↓
cookie-source-resolver 选择 Profile
        ↓
检查 Cookie 文件是否存在且可读
        ↓
生成本任务 cookieArgs / cookiesPath
        ↓
buildBaseYtDlpArgs(...)
        ↓
执行 yt-dlp
```

关键要求：

- Cookie 选择结果应保存在当前 `queueItem` 或 `downloadContext` 中。
- 不要每次重建 yt-dlp 参数时重新随机选择 Profile。
- 主下载和 HLS/直链 fallback 应使用同一个 Profile。
- 标题预览、元数据探测、Headless 提取如果需要 Cookie，也应使用同一选择结果。
- `skipCookies` 为真时不得强行注入 Profile Cookie。
- 如果当前任务已经传入了临时会话 Cookie，应明确优先级，不能被普通 Profile 覆盖。

建议优先级：

```text
显式临时会话 Cookie
    > URL 匹配的 Cookie Profile
    > 旧版全局 Cookie 配置
    > 不使用 Cookie
```

## 8. 现有代码接入点

### 8.1 `modules/cookie-source-resolver.js`

建议新增或扩展：

- `normalizeHostname(url)`
- `normalizeCookieProfiles(settings)`
- `matchCookieProfile(url, profiles)`
- `resolveCookieProfileForUrl(url, settings)`
- `validateCookieFile(filePath)`

此模块负责纯粹的域名、Profile 和 Cookie 来源决策，尽量不要把 UI 逻辑放进来。

### 8.2 `modules/download-engine.js`

重点接入位置：

- `buildBaseYtDlpArgs()`：保留传入本任务 Cookie 参数的能力。
- `addCookieArgs()`：改为支持已经解析出的本任务 Cookie，而不是始终只读全局设置。
- 创建下载上下文的位置：缓存本次 URL 的 Cookie 解析结果。
- 主下载流程：在构建 yt-dlp 参数前解析 Profile。
- fallback 下载流程：复用主流程解析结果。
- Headless 提取流程：支持将匹配到的 Cookie 文件传入浏览器提取。

### 8.3 `script.js`

重点接入位置：

- 默认 `settings`：加入 `cookieProfiles: []`。
- `normalizeSettingsForSchema()`：处理旧设置和非法 Profile。
- Cookie 设置事件：新增 Profile 的增删改和保存。
- 设置 UI 初始化：渲染 Profile 列表和匹配域名列表。
- 保存设置：沿用已有设置持久化机制。

### 8.4 `index.html` 和 `styles.css`

建议增加一个 Cookie Profile 管理区域，每个 Profile 支持：

- Profile 名称
- Cookie 文件路径
- 域名列表
- 添加域名
- 删除域名
- 启用/禁用
- 文件存在性状态
- 测试按钮

MVP 不要求复杂的拖拽排序；优先保证配置清楚、可读、可验证。

## 9. 兼容性要求

1. 旧版只有 `cookieMethod/cookieBrowser/cookiesPath` 时，插件仍然可以正常启动。
2. 没有 `cookieProfiles` 时，行为与当前版本一致。
3. 不能强制用户重新配置现有 Cookie。
4. 不能把旧的单文件 Cookie 自动错误归类到某个网站。
5. 不应改变已有 YouTube 自动浏览器 Cookie 检测的行为，除非明确选择了 Profile。
6. Profile 文件失效时，应提示用户并允许回退到全局 Cookie或无 Cookie模式。

## 10. Cookie 文件安全要求

- Cookie 文件路径可以持久化，但 Cookie 内容不能写入 `settings.json`。
- 日志只允许记录 Profile ID、Profile 名称、匹配域名和错误类型。
- 不打印 `--cookies` 后面的文件内容。
- 不把 Cookie 文件加入 Git。
- 不新增测试用真实 Cookie。
- 测试用 Cookie 文件必须是空文件、脱敏文件或临时 fixture。
- 删除 Profile 时只删除配置，不删除用户实际 Cookie 文件，除非用户明确确认。

## 11. 验收标准

### 基本匹配

- 配置 `x.txt`，域名包含 `x.com` 后，X 页面下载使用 `x.txt`。
- `twitter.com` 和 `x.com` 可以配置到同一个 Profile。
- `video.twimg.com`、`pbs.twimg.com` 可以映射到 X Profile。
- 配置 `youtube.txt` 后，YouTube 下载使用 `youtube.txt`。

### 隔离性

- YouTube 任务不会使用 X Cookie。
- X 任务不会使用 YouTube Cookie。
- 同时下载 X 和 YouTube 时，两条任务的 Cookie 参数互不影响。
- 重试、HLS fallback、Headless fallback 不会切换到错误 Profile。

### 回退和异常

- URL 没有匹配 Profile 时，旧版全局 Cookie仍然有效。
- Profile 文件不存在时，界面显示错误，下载流程不会崩溃。
- Profile 文件不可读时，日志给出明确错误但不泄露 Cookie内容。
- 没有任何可用 Cookie 时，可以按照原逻辑无 Cookie下载。

### 配置持久化

- 重启插件后 Profile 配置仍然存在。
- 旧设置升级后不丢失原有 `cookiesPath`。
- 新增、编辑、删除 Profile 后，下一次下载立即生效。

## 12. 建议测试用例

至少覆盖以下测试：

```text
1. https://x.com/...                  -> x
2. https://twitter.com/...            -> x
3. https://video.twimg.com/...        -> x
4. https://pbs.twimg.com/...          -> x
5. https://www.youtube.com/watch?... -> youtube
6. https://youtu.be/...               -> youtube
7. https://unknown.example/...        -> legacy fallback
8. 同一 hostname 配置两个 Profile    -> priority / 配置顺序生效
9. cookiesPath 不存在                 -> 明确错误，不崩溃
10. 两个并发任务使用不同 Profile      -> 参数互不污染
11. 主下载失败后 fallback             -> 沿用原 Profile
12. `skipCookies=true`                -> 不注入 Cookie
```

## 13. 非目标范围

本次功能暂不要求：

- 自动破解或刷新失效 Cookie。
- 自动登录网站。
- 自动从浏览器导出多个独立 Cookie 文件。
- 识别所有网站的真实 CDN 跳转关系。
- 修改 yt-dlp 本身。
- 将 Cookie 同步到云端。
- 将 Cookie 文件提交到仓库。

## 14. 推荐开发顺序

1. 先实现无 UI 的域名标准化和 Profile 匹配函数。
2. 为匹配函数补充 X、Twitter、Twimg、YouTube 和未知域名测试。
3. 将匹配结果接入 `download-engine.js` 的本任务参数。
4. 验证主下载、预览、fallback 和 Headless 流程。
5. 加入旧版全局 Cookie 回退。
6. 再实现设置界面的 Profile 管理。
7. 最后补充文件检查、错误提示和并发测试。

## 15. 交接给下一对话时的简短说明

请基于当前 `codex/video-downloader-clean-upload` 分支，实现本文档中的“按网站自动选择 Cookie Profile”功能。

优先修改：

1. `modules/cookie-source-resolver.js`
2. `modules/download-engine.js`
3. `script.js`
4. `index.html`
5. `styles.css`

先做 Cookie 路由核心和测试，再做 UI。不要删除现有 Cookie、YouTube 自动检测、会话 Cookie、下载 fallback 和旧版全局 Cookie 兼容逻辑。
