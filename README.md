<div align="center">

# 雀语飞书 (QueyuFeishu)

**轻量、稳定的语雀知识库导出 & 本地 Markdown/CSV 批量迁移到飞书 Wiki 工具集**

[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Feishu Open API](https://img.shields.io/badge/Feishu-Docx%20%26%20Wiki%20API-00D6B9)](https://open.feishu.cn/)
[![GitHub Stars](https://img.shields.io/github/stars/parallelarc/queyufeishu?style=flat)](https://github.com/parallelarc/queyufeishu/stargazers)

[快速开始](#-快速开始) · [核心特性](#-核心特性) · [仅上传 Markdown 到飞书](#-场景一仅将本地-markdown--csv-上传到飞书) · [语雀整库导出](#-场景二从语雀导出知识库再上传) · [飞书应用配置指南](feishu-uploader/README.md)

</div>

---

## 为什么做这个工具？

从语雀迁移到飞书，或把本地 Markdown 笔记批量同步到飞书知识库时，常见一堆脏活累活：

- 手动导入会丢失多层目录树，文档一多根本整理不过来
- 语雀图片带防盗链或后续失效，长文档上百张图容易上传错位、触发限频中断
- 语雀表格（`lakesheet`）无法直接当普通 Markdown 导出
- 很多搬家脚本会直接修改你的源 Markdown 文件，或遇到 Token 过期、单图失败就整批重来

**雀语飞书**把整套流程拆成两个独立、轻量的脚本——既可以**从语雀整库一键迁到飞书**，也可以**只用上传器把任意本地 Markdown / CSV（含单文件或整目录）同步到飞书 Wiki**。

```mermaid
flowchart LR
  A["语雀知识库<br/>文档 / 表格 / 图片"] -- "export.js (零依赖)" --> B["本地目录 docs/<br/>Markdown + CSV"]
  C["任意本地笔记<br/>单文件或目录"] --> B
  B -- "按需缓存图片 (_images)" --> D["feishu-uploader<br/>原生块转换 + 分块写入"]
  D -- "自动重试 & Token 续期" --> E["飞书 Wiki 知识库<br/>完整保留目录与排版"]
```

---

## ✨ 核心特性

| 能力 | 说明 |
| --- | --- |
| **两条独立链路** | 既支持「语雀导出 → 飞书上传」全流程，也支持直接上传任意本地 `.md` / `.csv` 文件或目录 |
| **原生块高保真转换** | 调用飞书官方 `docx` convert API，原生还原标题、列表、代码块、引用、表格与图片 |
| **精准绑图不乱序** | 基于飞书 `block_id_to_image_urls` 与文档树 DFS 顺序绑定图片，百图长文档也不错位 |
| **保护源文件 & 按需缓存** | 仅为待上传文档下载并哈希缓存远程图片到 `_images/`，默认内存替换不改动原 `.md`（可选 `--rewrite-markdown`） |
| **语雀表格自动转换** | 语雀 `lakesheet` 自动导出为 CSV，上传时自动转为飞书原生表格（兼容引号、逗号、竖线转义） |
| **大文档与长任务护航** | 自动按单次 1000 块 / 20 图分块写入；HTTP 429/5xx/限频自动指数退避重试；`user_access_token` 自动续期 |
| **安全增量与离线预览** | 默认按自然序遍历并跳过已有非空文档；`--dry-run` 零联网预览；`--reupload-existing` 先写新内容、图片全成功后再删旧内容 |
| **零负担上手** | `export.js` 零第三方依赖（Node.js 18+ 原生 `fetch`）；飞书上传器仅依赖官方 SDK、`axios`、`dotenv` |

---

## 🚀 快速开始

### 前置条件

- **Node.js >= 18**
- 飞书开放平台自建应用（开通 Wiki 与 Docx 读写权限，详见 [配置步骤](feishu-uploader/README.md)）

```bash
git clone https://github.com/parallelarc/queyufeishu.git
cd queyufeishu
```

---

### 📤 场景一：仅将本地 Markdown / CSV 上传到飞书

如果你已经有本地 `.md` / `.csv` 文件（不涉及语雀导出），直接进入 `feishu-uploader/` 即可：

```bash
cd feishu-uploader
npm install
cp .env.example .env
```

编辑 `feishu-uploader/.env`，填入飞书应用凭证与目标知识库信息（如何获取 Space ID 与权限配置见 [feishu-uploader/README.md](feishu-uploader/README.md)）：

```dotenv
FEISHU_APP_ID=your_app_id
FEISHU_APP_SECRET=your_app_secret
FEISHU_WIKI_SPACE_ID=your_wiki_space_id
FEISHU_WIKI_PARENT_NODE_TOKEN=          # 留空则上传到知识库根目录
FEISHU_MARKDOWN_DIR=../docs             # 命令行省略路径时的默认目录
```

先离线预览，再正式上传：

```bash
# 1. 离线预览目录树、文档数与图片数（无需授权、不联网、不写文件）
node upload.js ../docs/某知识库 --dry-run

# 2. 上传单个 Markdown 或 CSV 文件
node upload.js ./项目笔记.md

# 3. 上传整个目录（保留子目录层级，默认跳过飞书已有非空文档）
node upload.js ../docs/某知识库

# 4. 覆盖重传已有文档
node upload.js ../docs/某知识库 --reupload-existing
```

<details>
<summary>查看终端输出示例与全部 CLI 参数</summary>

**离线预览输出示例：**

```text
[INFO] 仅预览（不联网、不写文件）: /path/to/docs/项目资料
  01-环境搭建/
    后端开发环境.md
    端口对照表.csv
  02-架构设计.md
[INFO] 共 3 个文档，远程图片 169 张，本地图片 0 张
```

**常用参数：**

| 参数 | 说明 |
| --- | --- |
| `<文件或目录>` | 可选位置参数，指定单个 `.md` / `.csv` 或目录；省略时使用 `FEISHU_MARKDOWN_DIR` |
| `--dry-run` | 仅扫描本地目录树并统计文档和图片数，不联网、不下载、不改写文件 |
| `--reupload-existing` / `--overwrite` | 覆盖飞书同名非空文档（先追加新内容，图片全部成功后删除旧内容） |
| `--rewrite-markdown` | 将成功缓存到 `_images/` 的图片相对路径写回源 `.md` 文件（默认不修改源文件） |
| `--help` / `-h` | 查看完整命令行帮助 |

</details>

---

### 🔄 场景二：从语雀导出知识库再上传

#### 1. 准备语雀 Cookie

<details>
<summary>展开查看 Cookie 导出方法</summary>

1. 在浏览器中登录语雀（如 `https://myteam.yuque.com`）。
2. 使用 [Cookie Exporter](https://chromewebstore.google.com/detail/cookie-exporter/fhnmmidekmgocpjdceeffppcodigillk) 等扩展，仅导出该站点的 Cookie，格式选择 **JSON 数组**（每项包含 `name` 和 `value`）：

   ```json
   [
     { "name": "_yuque_session", "value": "替换为实际值" }
   ]
   ```

3. 将文件保存为项目根目录下的 `cookies.json`（已在 `.gitignore` 中忽略），或通过 `YUQUE_COOKIE_FILE` 指定路径。

</details>

#### 2. 运行导出（项目根目录）

```bash
export YUQUE_HOST=https://myteam.yuque.com

# 导出全部知识库到 docs/
node export.js

# 只导出指定知识库（按 slug 精确匹配或名称关键字筛选）
node export.js "项目资料"
```

导出结果自动按「知识库 → 章节目录」组织到 `docs/` 下（Markdown → `.md`，语雀表格 → `.csv`），已存在的 `.md` 会自动跳过支持断点续传。随后按上方 **场景一** 运行 `feishu-uploader/upload.js` 上传即可。

---

## 📁 项目结构

```text
queyufeishu/
├── export.js                  # 语雀知识库导出脚本（零依赖）
├── feishu-uploader/           # 飞书 Wiki 批量上传工具
│   ├── upload.js              # 上传主程序（CLI + SDK 封装）
│   ├── upload.test.js         # 单元测试（node --test）
│   ├── package.json
│   ├── .env.example
│   └── README.md              # 飞书开放平台权限与 OAuth 详细指南
├── docs/                      # 默认导出目录（git 已忽略）
└── LICENSE
```

---

## 🧪 开发与测试

```bash
cd feishu-uploader
npm install
npm test
```

## 🔐 安全提示

- `cookies.json`、`feishu-uploader/.env`、`feishu-uploader/user_token.json` 均包含敏感凭证，已在 `.gitignore` 中默认忽略，请勿提交到公开仓库。
- `user_token.json` 以 `0600` 权限保存，运行期间支持自动续期；需要切换账号时删除该文件重新运行即可。

## 🤝 参与贡献

欢迎通过 [Issues](https://github.com/parallelarc/queyufeishu/issues) 反馈兼容问题或提交 Pull Request！如果这个工具帮你省下了搬家时间，欢迎点个 ⭐️ Star 支持一下。

## 📄 License

本项目基于 [MIT License](LICENSE) 开源。
