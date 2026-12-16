# 飞书文档上传工具

将语雀导出的 Markdown / CSV 文档批量上传到飞书知识库。

## 配置步骤

### 1. 创建飞书应用

1. 访问 [飞书开放平台](https://open.feishu.cn/)
2. 点击「创建企业自建应用」
3. 获取 **App ID** 和 **App Secret**

### 2. 配置应用权限

在应用详情页 → 「权限管理」中开通以下权限：

| 权限 | 用途 |
|------|------|
| `docx:document:readonly` | 读取文档 |
| `docx:document:create` | 创建文档 |
| `docx:document:write_only` | 写入文档 |
| `docx:document.block:convert` | 将 Markdown 转换为飞书原生块 |
| `docs:document.media:upload` | 上传文档图片素材 |
| `drive:file:upload` | 上传文档图片素材 |
| `wiki:node:create` | 创建 Wiki 节点 |
| `wiki:node:read` | 读取 Wiki 节点 |
| `wiki:node:retrieve` | 查询 Wiki 节点 |
| `wiki:wiki` / `wiki:wiki:readonly` | 读写 Wiki |
| `wiki:space:retrieve` | 读取 Wiki 空间信息 |

### 3. 获取目标 Wiki 信息

需要配置两个值：**Space ID**（必填）和 **Parent Node Token**（可选）。

**获取 Space ID：**
1. 打开飞书，进入目标知识库
2. 点击右上角「设置」→「基本设置」
3. 找到「空间 ID」，复制填入 `FEISHU_WIKI_SPACE_ID`

**获取 Parent Node Token（可选）：**
1. 打开目标父页面（文档或文件夹）
2. 从 URL 中提取 token：
   - `https://xxx.feishu.cn/wiki/ABC123` → token 是 `ABC123`
   - `https://xxx.feishu.cn/docx/ABC123` → token 是 `ABC123`
3. 留空则上传到知识库根部

### 4. 编辑配置

在项目根目录进入上传工具目录，安装依赖并复制示例文件。后续命令均在 `feishu-uploader/` 目录运行。

```bash
cd feishu-uploader
npm install
cp .env.example .env
```

`.env` 中所有配置项：

```bash
# 飞书应用凭证（必填）
FEISHU_APP_ID=cli_xxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxx

# 飞书 Wiki 配置（FEISHU_WIKI_SPACE_ID 必填）
FEISHU_WIKI_SPACE_ID=xxxxxxxxxx
FEISHU_WIKI_PARENT_NODE_TOKEN=       # 留空则上传到知识库根部

# 待上传的文档目录（默认 ../docs）
FEISHU_MARKDOWN_DIR=../docs/你的知识库名称
```

### 5. 首次运行与授权

可先用 `--dry-run` 检查范围。首次正式上传时会触发飞书 OAuth 授权流程。

```bash
node upload.js --dry-run
node upload.js
```

程序会打印一个授权链接，按以下步骤操作：

1. 复制终端中的链接，在浏览器中打开
2. 登录飞书并点击「授权」
3. 授权后页面会跳转，浏览器地址栏变为：
   `https://open.feishu.cn/connect/landing/component/callback?code=XXXXXX&state=uploader`
4. 复制 `code=` 后面的值（或直接复制整个 URL），粘贴到终端中

授权成功后，`user_token.json` 保存访问令牌、刷新令牌及可用的过期时间，请勿分享。启动和上传期间，令牌剩余有效期不足 5 分钟时会自动续期。接口提示令牌过期时，工具会尝试刷新一次并重放请求，立即保存新令牌。刷新凭证缺失、过期或续期失败时，按提示重新授权。

### 6. 日常使用

```bash
node upload.js --help                            # 或 -h
node upload.js                                   # 使用 FEISHU_MARKDOWN_DIR，默认 ../docs
node upload.js ./美年大健康项目-01.md             # 单个 Markdown
node upload.js ../docs/某知识库/表格.csv          # 单个 CSV
node upload.js ../docs/某知识库 --dry-run         # 离线预览
node upload.js ../docs/某知识库                   # 上传目录中的内容
node upload.js ../docs/某知识库 --rewrite-markdown
node upload.js ../docs/某知识库 --reupload-existing
npm run upload -- ../docs/某知识库 --dry-run      # 通过 npm 传递参数
```

每次最多传一个路径。命令行相对路径从当前工作目录解析，配置的相对路径从 `upload.js` 所在目录解析。目录中的子目录会成为 Wiki 节点，所选目录本身不会再套一层。单个文件直接上传到目标父节点。

| 参数 | 行为 |
|------|------|
| `--dry-run` | 只显示本地目录树、文档总数及远程和本地图片引用次数。无需授权，不联网、不下载、不写文件，即使同时传入写回参数也只预览。 |
| `--rewrite-markdown` | 把成功缓存的图片相对路径写回原 `.md`。默认只在内存中替换。CSV 源文件始终保持不变。 |
| `--reupload-existing` / `--overwrite` | 覆盖同名非空文档，默认跳过。预览时无法判断飞书上哪些文档会被跳过。 |
| `--help` / `-h` | 显示用法并退出。 |

## 支持的文件类型

| 类型 | 处理方式 |
|------|---------|
| `.md` | 通过飞书 convert API 转为原生块 |
| `.csv` | 转为 Markdown 表格后走 convert API |

## 工作流程

1. 按名称自然排序扫描文件，例如 `2.md` 先于 `10.md`。根据目录层级创建或复用 Wiki 节点，先判断是否跳过已有文档。
2. 仅为需要上传的文档缓存远程图片。缓存位于所选目录下的 `_images/`，单文件则位于文件同级的 `_images/`。同一 URL 在本次运行中复用，后续运行也会查找已有哈希文件。
3. 用飞书 convert API 将内容转为原生块，分批写入并绑定图片。终端显示文档、分块和多张图片的进度。
4. 遇到 HTTP 429、5xx、飞书限频或临时错误以及网络瞬断时，自动指数退避重试，最多重试 4 次。若响应有 `Retry-After`，至少等待指定时间。

## 图片失败与重传

图片下载超时、404、超过 20 MB 或上传绑定失败时，会告警并继续处理其他图片。结束时会列出不完整文档的相对路径、图片链接或本地路径和原因，退出码为 1。这些文档不计入完整上传数。

覆盖重传会先追加新内容，图片全部成功后才删除旧内容。若有图片失败，旧内容和追加内容会同时保留。修复问题后，使用与原上传相同的路径范围和目标父节点，加上 `--reupload-existing` 再运行。若只重传一个嵌套文档，请将 `FEISHU_WIKI_PARENT_NODE_TOKEN` 指向它在飞书中的直接父节点。

## 项目结构

```
feishu-uploader/
├── upload.js          # 主程序
├── user_token.json    # 缓存的 OAuth 用户令牌（自动生成）
├── package.json       # 依赖配置
└── .env               # 本地配置（需自行创建）
```

## 常见问题

**Q: 报错「应用未获取所需的用户授权」**
检查飞书应用是否已发布（版本管理 → 创建版本 → 发布），并确认权限全部开通。

**Q: 报错「目标 Wiki 节点权限不足」**
确保授权的飞书用户对目标知识库拥有编辑权限。

**Q: 如何更换授权账号？**
删除 `user_token.json`，重新运行即可触发授权流程。
