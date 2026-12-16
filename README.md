# Yuque Exporter

语雀知识库导出 + 飞书上传工具集。

## 项目结构

```
yuque_exporter/
├── export.js              # 语雀知识库导出脚本
├── feishu-uploader/       # 飞书文档上传工具
│   ├── upload.js
│   ├── package.json
│   └── .env.example
└── docs/                  # 导出输出目录（git 已忽略）
```

---

## 一、导出语雀文档

### 前置条件

- Node.js >= 18（使用原生 `fetch`）
- 语雀账号的浏览器 Cookie

### 操作步骤

**1. 获取 Cookie 文件**

1. 在浏览器中登录团队语雀，例如 `https://myteam.yuque.com`。
2. 使用 [Cookie Exporter](https://chromewebstore.google.com/detail/cookie-exporter/fhnmmidekmgocpjdceeffppcodigillk) 等工具，仅导出该站点的 Cookie，格式选择 JSON 数组。每项至少需要 `name` 和 `value`，例如：

   ```json
   [
     { "name": "_yuque_session", "value": "替换为实际值" }
   ]
   ```

3. 将文件保存为项目根目录下的 `cookies.json`，或通过 `YUQUE_COOKIE_FILE` 指定文件路径。Cookie 含登录凭证，请妥善保管。

**2. 运行导出**

在项目根目录执行以下命令，把示例域名换成你的团队网址。未设置 `YUQUE_HOST`、仍使用占位符 `https://xxx.yuque.com` 或找不到 Cookie 文件时，脚本会提示原因并以退出码 1 结束。

```bash
node export.js --help                 # 或 -h，无需配置
export YUQUE_HOST=https://myteam.yuque.com
node export.js                        # 导出所有知识库
node export.js "项目资料"             # 按 slug 精确匹配或名称关键字筛选
```

**3. 查看结果**

导出的文档保存在 `docs/` 目录下，按知识库 → 目录结构组织：

```
docs/
└── 知识库名称/
    ├── 章节目录/
    │   ├── 文档1.md
    │   └── 表格数据.csv
    └── 文档2.md
```

- Markdown 文档 → `.md` 文件
- 语雀表格（lakesheet）→ `.csv` 文件
- 已存在的 Markdown 文件会自动跳过（支持断点续传）

**4. Cookie 过期处理**

如果运行报错 `HTTP 401/403`，说明 Cookie 已过期，重新执行步骤 1 获取新的 Cookie 文件即可。

---

## 二、上传到飞书

### 前置条件

- Node.js >= 18
- 飞书开放平台应用（见[权限和授权配置](feishu-uploader/README.md)）

### 操作步骤

**1. 安装依赖**

```bash
cd feishu-uploader
npm install
```

**2. 配置环境变量**

```bash
cp .env.example .env
```

编辑 `.env`，填入飞书应用凭证：

```
FEISHU_APP_ID=your_app_id
FEISHU_APP_SECRET=your_app_secret
FEISHU_WIKI_SPACE_ID=your_wiki_space_id
FEISHU_WIKI_PARENT_NODE_TOKEN=
FEISHU_MARKDOWN_DIR=../docs
```

**3. 预览与上传**

在 `feishu-uploader/` 中运行。可以指定一个 Markdown、CSV 文件或目录，省略路径时使用 `FEISHU_MARKDOWN_DIR`，默认 `../docs`。指定目录时上传该目录下的内容，指定单文件时直接上传到目标父节点。

```bash
node upload.js --help                          # 或 -h
node upload.js ../docs/某知识库 --dry-run       # 仅查看目录树、文档数和远程/本地图片数
node upload.js ./美年大健康项目-01.md           # 上传单个文件
node upload.js ../docs/某知识库/表格.csv
node upload.js ../docs/某知识库                 # 上传整个目录
npm run upload                                 # 使用配置中的路径
npm run upload -- --dry-run                     # 通过 npm 传递参数
```

- `--dry-run` 无需凭证，不联网、不下载图片、不写文件。预览统计本地候选文档，无法判断哪些飞书文档已有内容。
- 默认跳过同名非空文档。添加 `--reupload-existing` 或 `--overwrite` 可覆盖重传。
- 只为实际上传的文档下载远程图片并缓存到 `_images/`，默认保留源文件。添加 `--rewrite-markdown` 才会将成功缓存的图片路径写回原 `.md` 文件。
- 首次正式上传时按提示完成飞书 OAuth 授权。令牌保存在 `user_token.json`，启动及上传期间会自动续期，续期失败会提示重新授权。遇到限频或短暂故障时自动退避重试，最多重试 4 次。
- 单图失败会继续处理其余图片，最后列出不完整文档与失败图片，并以退出码 1 结束。覆盖时如有图片失败，会保留旧内容并在末尾追加新内容。修复后用相同路径和父节点加 `--reupload-existing` 重传。

详见[飞书上传工具使用说明](feishu-uploader/README.md)。
