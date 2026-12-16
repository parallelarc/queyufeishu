/**
 * 飞书文档上传工具 - 使用官方 SDK
 */

require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const lark = require('@larksuiteoapi/node-sdk');

// 配置
const CONFIG = {
  appId: process.env.FEISHU_APP_ID,
  appSecret: process.env.FEISHU_APP_SECRET,
  wikiSpaceId: process.env.FEISHU_WIKI_SPACE_ID,
  wikiParentNodeToken: process.env.FEISHU_WIKI_PARENT_NODE_TOKEN || '',
  markdownDir: process.env.FEISHU_MARKDOWN_DIR || '../docs',
  userTokenFile: './user_token.json',
  imageAssetDir: '_images',
};

function parseCliArgs(argv) {
  const options = {
    targetPath: null,
    reuploadExisting: false,
    dryRun: false,
    rewriteMarkdown: false,
    help: false,
  };
  for (const arg of argv) {
    switch (arg) {
      case '--overwrite':
      case '--reupload-existing': options.reuploadExisting = true; break;
      case '--dry-run': options.dryRun = true; break;
      case '--rewrite-markdown': options.rewriteMarkdown = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('-')) throw new Error('未知参数 ' + arg + '，请使用 --help 查看用法');
        if (options.targetPath) throw new Error('一次只能指定一个文件或目录');
        options.targetPath = arg;
    }
  }
  return options;
}

function printHelp() {
  console.log([
    '用法：node upload.js [文件或目录] [选项]',
    '支持单个 .md、.csv 文件或目录。省略路径时使用 FEISHU_MARKDOWN_DIR，默认 ../docs。',
    '  --dry-run                       仅预览目录树和文档、图片数量，不联网、不写文件',
    '  --rewrite-markdown              将缓存图片的相对路径写回源 .md（默认仅在内存中替换）',
    '  --reupload-existing, --overwrite 覆盖已有内容，默认跳过非空同名文档',
    '  --help, -h                      显示帮助',
    '示例：node upload.js ../docs/某知识库 --dry-run',
    '      node upload.js ./美年大健康项目-01.md',
  ].join('\n'));
}

// 颜色输出
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  blue: '\x1b[36m',
};

function log(color, prefix, message) {
  console.log(`${color}[${prefix}]${colors.reset} ${message}`);
}

function info(message) { log(colors.blue, 'INFO', message); }
function success(message) { log(colors.green, 'SUCCESS', message); }
function warn(message) { log(colors.yellow, 'WARN', message); }
function error(message) { log(colors.red, 'ERROR', message); }

const retryableCodes = new Set([99991400, 1771001, 1771002, 1771005]);
const networkErrors = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNABORTED']);
const expiredTokenCodes = new Set([99991663, 99991664, 99991668, 99991677]);
const maxImageBytes = 20 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function checkFeishuResponse(data, headers) {
  if (data?.code != null && Number(data.code) !== 0) {
    const e = new Error(data.msg || '飞书错误码 ' + data.code);
    e.response = { data, headers };
    throw e;
  }
  return data;
}

function retryAfterMs(headers, now = Date.now()) {
  const value = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (value == null) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  return Math.max(0, Date.parse(value) - now) || 0;
}

async function withRetry(request, { maxRetries = 4, baseDelayMs = 500, wait = sleep } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await request();
      return checkFeishuResponse(result, result?.headers);
    } catch (e) {
      const status = e.response?.status ?? e.status;
      const code = e.response?.data?.code ?? e.code;
      const retryable = status === 429 || (status >= 500 && status < 600) ||
        retryableCodes.has(Number(code)) || networkErrors.has(code);
      if (!retryable || attempt >= maxRetries) throw e;

      const delay = Math.max(baseDelayMs * 2 ** attempt, retryAfterMs(e.response?.headers));
      const reason = status ? 'HTTP ' + status : code;
      warn('飞书请求暂时失败 (' + reason + ')，' + delay / 1000 +
        ' 秒后重试 [' + (attempt + 1) + '/' + maxRetries + ']');
      await wait(delay);
    }
  }
}

class UserAuthorizationError extends Error {}

function getApiErrorMessage(e) {
  if (e.message?.includes('maxContentLength')) return '图片超过 20MB';
  const data = e.response?.data;
  const details = [];
  if (data?.field_violations) details.push({ field_violations: data.field_violations });
  if (data?.helps) details.push({ helps: data.helps });
  if (data?.error) details.push({ error: data.error });
  if (data?.log_id) details.push({ log_id: data.log_id });
  const detailText = details.length ? ` ${JSON.stringify(details)}` : '';
  return (data?.msg || e.message || 'unknown error') + detailText;
}

function isNodePermissionError(e) {
  return e.response?.data?.code === 131006 || getApiErrorMessage(e).includes('permission denied');
}

function isMissingAuthScopeError(e) {
  const message = getApiErrorMessage(e);
  return e.response?.data?.code === 99991679 ||
    message.includes('required one of these privileges') ||
    message.includes('应用未获取所需的用户授权');
}

function getMissingAuthScopeHint(e) {
  const message = getApiErrorMessage(e);
  if (message.includes('docs:document.media:upload')) {
    return '飞书用户授权缺少图片素材上传权限 docs:document.media:upload，请在开放平台开通后重新授权';
  }
  if (message.includes('docx:document.block:convert')) {
    return '飞书用户授权缺少 Markdown 转块权限 docx:document.block:convert，请在开放平台开通后重新授权';
  }
  return '飞书用户授权缺少必要权限，请在开放平台开通后重新授权';
}

/**
 * 飞书 API 客户端
 */
class FeishuApi {
  constructor(appId, appSecret, userTokenFile = CONFIG.userTokenFile) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.userTokenFile = userTokenFile;
    // SDK 的 uploadAll 只返回 data，需在它丢弃业务错误码之前检查响应。
    const httpInstance = axios.create({ timeout: 60000 });
    httpInstance.interceptors.response.use((res) => checkFeishuResponse(res.data, res.headers));
    this.client = new lark.Client({
      appId,
      appSecret,
      httpInstance,
      disableTokenCache: true,
      // 请求错误统一交给重试和汇总逻辑，避免 SDK 在每次重试前输出异常堆栈。
      loggerLevel: lark.LoggerLevel.error,
      logger: { error() {} },
    });
    this.userToken = null;
    this.tokenData = null;
    this.childrenCache = new Map();
  }

  setUserToken(token) {
    this.userToken = token;
  }

  getOptions() {
    return this.userToken ? lark.withUserAccessToken(this.userToken) : undefined;
  }

  async getTenantAccessToken() {
    const res = await withRetry(() => this.client.request({
      url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      method: 'POST',
      data: {
        app_id: this.appId,
        app_secret: this.appSecret,
      },
    }));
    if (!res.tenant_access_token) throw new Error('未获取到 tenant_access_token');
    return res.tenant_access_token;
  }

  async requestUserToken(endpoint, data) {
    const tenantToken = await this.getTenantAccessToken();
    return withRetry(async () => {
      const res = await axios.post('https://open.feishu.cn/open-apis/authen/v1/oidc/' + endpoint, data, {
        headers: { Authorization: 'Bearer ' + tenantToken, 'Content-Type': 'application/json' },
        timeout: 30000,
      });
      checkFeishuResponse(res.data, res.headers);
      if (res.data?.code !== 0 || !res.data?.data?.access_token) {
        throw new Error('飞书未返回有效的 user_access_token');
      }
      return res.data.data;
    });
  }

  async getUserAccessToken(code) {
    return this.requestUserToken('access_token', { grant_type: 'authorization_code', code });
  }

  saveUserToken(data) {
    const now = Date.now();
    const token = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: now + (data.expires_in ?? 7200) * 1000,
    };
    if (data.refresh_expires_in != null) {
      token.refresh_expires_at = now + data.refresh_expires_in * 1000;
    } else if (token.refresh_token && token.refresh_token === this.tokenData?.refresh_token) {
      token.refresh_expires_at = this.tokenData.refresh_expires_at;
    }
    fs.writeFileSync(this.userTokenFile, JSON.stringify(token, null, 2), { mode: 0o600 });
    this.tokenData = token;
    this.setUserToken(token.access_token);
  }

  async refreshUserAccessToken(refreshToken) {
    const data = await this.requestUserToken('refresh_access_token', {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    this.saveUserToken({ ...data, refresh_token: data.refresh_token || refreshToken });
    info('飞书用户授权已自动续期');
  }

  async renewUserToken() {
    const token = this.tokenData;
    if (!token?.refresh_token || (token.refresh_expires_at != null && token.refresh_expires_at <= Date.now())) {
      throw new UserAuthorizationError('刷新凭证缺失或已过期，请重新授权');
    }
    try {
      await this.refreshUserAccessToken(token.refresh_token);
    } catch (e) {
      throw new UserAuthorizationError('飞书用户授权续期失败，请重新授权：' + getApiErrorMessage(e));
    }
  }

  tokenExpiresSoon() {
    return this.tokenData && !(this.tokenData.expires_at > Date.now() + 5 * 60 * 1000);
  }

  async loadUserToken() {
    if (!fs.existsSync(this.userTokenFile)) return false;
    try {
      this.tokenData = JSON.parse(fs.readFileSync(this.userTokenFile, 'utf-8'));
      this.setUserToken(this.tokenData?.access_token);
      if (!this.userToken || this.tokenExpiresSoon()) await this.renewUserToken();
      return true;
    } catch (e) {
      warn('无法使用已保存的用户授权：' + e.message);
      this.setUserToken(null);
      this.tokenData = null;
      return false;
    }
  }

  async callWithRetry(request) {
    let refreshed = false;
    return withRetry(async () => {
      if (!refreshed && this.tokenExpiresSoon()) {
        await this.renewUserToken();
        refreshed = true;
      }
      while (true) {
        try {
          const result = await request(this.getOptions());
          return checkFeishuResponse(result, result?.headers);
        } catch (e) {
          if (!expiredTokenCodes.has(Number(e.response?.data?.code ?? e.code))) throw e;
          if (refreshed) throw new UserAuthorizationError('续期后用户令牌仍无效，请重新授权');
          await this.renewUserToken();
          refreshed = true;
        }
      }
    });
  }

  /**
   * 生成 OAuth 授权 URL
   */
  getAuthUrl(state = 'uploader') {
    const redirectUri = encodeURIComponent('https://open.feishu.cn/connect/landing/component/callback');
    const scope = encodeURIComponent([
      'docx:document',
      'docx:document:create',
      'docx:document:write_only',
      'docx:document:readonly',
      'docx:document.block:convert',
      'docs:document.media:upload',
      'drive:file:upload',
      'wiki:node:create',
      'wiki:node:read',
      'wiki:node:retrieve',
      'wiki:wiki',
      'wiki:wiki:readonly',
      'wiki:space:retrieve',
    ].join(' '));
    return `https://open.feishu.cn/open-apis/authen/v1/authorize?redirect_uri=${redirectUri}&state=${state}&app_id=${this.appId}&scope=${scope}`;
  }

  /**
   * 创建 Wiki 节点
   */
  async createWikiNode(title, parentToken, spaceId) {
    return this.callWithRetry((auth) => this.client.wiki.spaceNode.create({
      path: { space_id: spaceId },
      data: {
        obj_type: 'docx',
        parent_node_token: parentToken || '',
        node_type: 'origin',
        title: title,
      },
    }, auth));
  }

  /**
   * 创建文档并获取 token
   */
  async createDoc(title, parentToken, spaceId) {
    const wikiResult = await this.createWikiNode(title, parentToken, spaceId);
    const nodeToken = wikiResult.data.node.node_token;
    const objToken = wikiResult.data.node.obj_token;
    return { nodeToken, documentToken: objToken };
  }

  getChildrenCacheKey(spaceId, parentToken) {
    return `${spaceId}:${parentToken || ''}`;
  }

  async listWikiChildren(parentToken, spaceId) {
    const cacheKey = this.getChildrenCacheKey(spaceId, parentToken);
    if (this.childrenCache.has(cacheKey)) {
      return this.childrenCache.get(cacheKey);
    }

    const items = [];
    let pageToken = undefined;
    do {
      const params = { page_size: 50 };
      if (pageToken) params.page_token = pageToken;
      if (parentToken) params.parent_node_token = parentToken;

      const res = await this.callWithRetry((auth) => this.client.wiki.spaceNode.list({
        path: { space_id: spaceId },
        params,
      }, auth));

      const data = res.data || {};
      items.push(...(data.items || []));
      pageToken = data.has_more ? data.page_token : undefined;
    } while (pageToken);

    this.childrenCache.set(cacheKey, items);
    return items;
  }

  addChildToCache(parentToken, spaceId, node) {
    const cacheKey = this.getChildrenCacheKey(spaceId, parentToken);
    if (this.childrenCache.has(cacheKey)) {
      this.childrenCache.get(cacheKey).push(node);
    }
  }

  async findWikiNodeByTitle(title, parentToken, spaceId) {
    const children = await this.listWikiChildren(parentToken, spaceId);
    return children.find((node) => node.title === title && node.obj_type === 'docx');
  }

  async getOrCreateWikiNode(title, parentToken, spaceId) {
    const existing = await this.findWikiNodeByTitle(title, parentToken, spaceId);
    if (existing) {
      return { node: existing, reused: true };
    }

    const result = await this.createWikiNode(title, parentToken, spaceId);
    const node = result.data.node;
    this.addChildToCache(parentToken, spaceId, node);
    return { node, reused: false };
  }

  async getOrCreateDoc(title, parentToken, spaceId) {
    const { node, reused } = await this.getOrCreateWikiNode(title, parentToken, spaceId);
    return { nodeToken: node.node_token, documentToken: node.obj_token, reused };
  }

  /**
   * 获取文档块列表
   */
  async getDocBlocks(documentId) {
    const res = await this.callWithRetry((auth) => this.client.docx.documentBlock.list({
      path: { document_id: documentId },
    }, auth));
    return res.data.items || [];
  }

  async getRootBlock(documentId) {
    const rootBlocks = await this.getDocBlocks(documentId);
    if (rootBlocks.length === 0) {
      throw new Error('无法获取文档根块');
    }
    return rootBlocks[0];
  }

  async getBlockChildren(documentId, blockId) {
    const items = [];
    let pageToken = undefined;
    do {
      const params = { page_size: 500 };
      if (pageToken) params.page_token = pageToken;
      const res = await this.callWithRetry((auth) => this.client.docx.documentBlockChildren.get({
        path: { document_id: documentId, block_id: blockId },
        params,
      }, auth));
      const data = res.data || {};
      items.push(...(data.items || []));
      pageToken = data.has_more ? data.page_token : undefined;
    } while (pageToken);
    return items;
  }

  async clearDocument(documentId) {
    const rootBlock = await this.getRootBlock(documentId);
    const rootBlockId = rootBlock.block_id;
    const children = await this.getBlockChildren(documentId, rootBlockId);
    await this.deleteRootChildrenPrefix(documentId, rootBlockId, children.length);
  }

  async deleteRootChildrenPrefix(documentId, rootBlockId, count) {
    let remaining = count;
    while (remaining > 0) {
      const batchSize = Math.min(remaining, 100);
      const clientToken = crypto.randomUUID();
      await this.callWithRetry((auth) => this.client.docx.documentBlockChildren.batchDelete({
        params: { client_token: clientToken },
        path: { document_id: documentId, block_id: rootBlockId },
        data: { start_index: 0, end_index: batchSize },
      }, auth));
      remaining -= batchSize;
    }
  }

  async convertMarkdownToBlocks(markdown, baseDir) {
    const content = normalizeMarkdownForConvert(markdown);
    const res = await this.callWithRetry((auth) => this.client.docx.document.convert({
      data: {
        content_type: 'markdown',
        content,
      },
    }, auth));

    const data = res.data || {};
    const blocks = (data.blocks || [])
      .filter((block) => block.block_type !== 1)
      .map((block) => normalizeConvertedBlock(block));
    const firstLevelBlockIds = getFirstLevelBlockIds(data.first_level_block_ids, blocks);
    const unmatchedImages = [];
    const imageByBlockId = buildImageByBlockId(data, blocks, firstLevelBlockIds, content, baseDir, unmatchedImages);

    return {
      blocks,
      unmatchedImages,
      imageByBlockId,
      firstLevelBlockIds,
    };
  }

  async writeMarkdownContent(documentId, markdown, options = {}) {
    const converted = await this.convertMarkdownToBlocks(markdown, options.baseDir || process.cwd());
    return this.createConvertedBlocks(documentId, converted, options);
  }

  async replaceMarkdownContent(documentId, markdown, options = {}) {
    const rootBlock = await this.getRootBlock(documentId);
    const oldChildren = await this.getBlockChildren(documentId, rootBlock.block_id);
    const result = await this.writeMarkdownContent(documentId, markdown, { ...options, index: -1 });
    if (result.imageFailures.length) {
      warn('图片未完整上传，已保留旧内容，新内容追加在文档末尾');
    } else if (oldChildren.length > 0) {
      await this.deleteRootChildrenPrefix(documentId, rootBlock.block_id, oldChildren.length);
    }
    return result;
  }

  async createConvertedBlocks(documentId, converted, options = {}) {
    const imageFailures = options.imageFailures || [];
    const failedDownloads = new Set(imageFailures.map((failure) => failure.url));
    for (const url of converted.unmatchedImages || []) {
      if (!failedDownloads.has(url)) recordImageFailure(imageFailures, url, '飞书转换未匹配到图片块');
    }
    if (!converted.blocks.length) return { imageFailures };
    const rootBlock = await this.getRootBlock(documentId);
    const firstLevelBlockIds = getFirstLevelBlockIds(converted.firstLevelBlockIds, converted.blocks);
    const chunks = chunkConvertedBlocks(firstLevelBlockIds, converted.blocks);
    const imageBindings = [];
    const usedRealBlockIds = new Set();
    let insertIndex = options.index ?? -1;

    for (const [i, chunk] of chunks.entries()) {
      logProgress('写入分块', i + 1, chunks.length);
      const clientToken = crypto.randomUUID();
      const res = await this.callWithRetry((auth) => this.client.docx.documentBlockDescendant.create({
        params: { client_token: clientToken },
        path: { document_id: documentId, block_id: rootBlock.block_id },
        data: {
          children_id: chunk.childrenId,
          descendants: chunk.descendants,
          index: insertIndex,
        },
      }, auth));
      if (insertIndex >= 0) {
        insertIndex += chunk.childrenId.length;
      }
      imageBindings.push(
        ...resolveChunkImageBindings(chunk, res, converted.imageByBlockId, usedRealBlockIds)
      );
    }

    for (const [i, { realBlockId, image }] of imageBindings.entries()) {
      if (failedDownloads.has(image.url)) continue;
      logProgress('上传图片', i + 1, imageBindings.length);
      try {
        await this.uploadAndBindImage(documentId, realBlockId, image);
      } catch (e) {
        if (e instanceof UserAuthorizationError) throw e;
        const reason = isMissingAuthScopeError(e) ? getMissingAuthScopeHint(e) : getApiErrorMessage(e);
        recordImageFailure(imageFailures, image.url, '上传或绑定失败：' + reason);
      }
    }
    return { imageFailures };
  }

  async uploadAndBindImage(documentId, imageBlockId, image) {
    const payload = await loadImagePayload(image.url, image.baseDir);
    if (payload.size > maxImageBytes) {
      throw new Error('图片超过 20MB，跳过: ' + payload.fileName);
    }

    const uploadRes = await this.callWithRetry((auth) => this.client.drive.media.uploadAll({
      data: {
        file_name: payload.fileName,
        parent_type: 'docx_image',
        parent_node: imageBlockId,
        size: payload.size,
        file: payload.buffer,
      },
    }, auth));

    const fileToken = uploadRes?.file_token;
    if (!fileToken) {
      throw new Error('图片素材上传未返回 file_token');
    }

    const replaceImage = { token: fileToken };
    if (image.alt) {
      replaceImage.caption = { content: image.alt };
    }

    const clientToken = crypto.randomUUID();
    await this.callWithRetry((auth) => this.client.docx.documentBlock.batchUpdate({
      params: { client_token: clientToken },
      path: { document_id: documentId },
      data: {
        requests: [{
          block_id: imageBlockId,
          replace_image: replaceImage,
        }],
      },
    }, auth));
  }
}

function logProgress(label, current, total) {
  const interval = Math.ceil(total / 25);
  if (total > 1 && (current === 1 || current === total || current % interval === 0)) {
    info('  ' + label + ' [' + current + '/' + total + ']');
  }
}

function recordImageFailure(failures, url, reason) {
  failures.push({ url, reason });
  warn('图片 ' + url + '：' + reason);
}

function normalizeMarkdownForConvert(markdown) {
  return String(markdown || '')
    .replace(/<\/?font[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ');
}

function normalizeConvertedBlock(block) {
  const normalized = JSON.parse(JSON.stringify(block));
  delete normalized.page;

  if (normalized.table?.property?.merge_info) {
    delete normalized.table.property.merge_info;
  }

  if (normalized.block_type === 27) {
    const caption = normalized.image?.caption;
    normalized.image = caption ? { caption } : {};
  }

  return normalized;
}

function getFirstLevelBlockIds(firstLevelBlockIds, blocks) {
  if (Array.isArray(firstLevelBlockIds) && firstLevelBlockIds.length > 0) {
    return firstLevelBlockIds;
  }

  const blockById = new Map(blocks.map((block) => [block.block_id, block]).filter(([id]) => id));
  const childIds = new Set();
  for (const block of blocks) {
    for (const childId of block.children || []) {
      childIds.add(childId);
    }
  }

  return blocks
    .filter((block) => block.block_id && !blockById.has(block.parent_id) && !childIds.has(block.block_id))
    .map((block) => block.block_id);
}

function collectImageBlockIdsInDocumentOrder(firstLevelBlockIds, blocks) {
  const blockById = new Map(blocks.map((block) => [block.block_id, block]).filter(([id]) => id));
  const rootIds = getFirstLevelBlockIds(firstLevelBlockIds, blocks);
  const visited = new Set();
  const orderedImageBlockIds = [];

  for (const rootId of rootIds) {
    for (const id of collectConvertedSubtreeIds(rootId, blockById, visited)) {
      const block = blockById.get(id);
      if (block?.block_type === 27 && block.block_id) {
        orderedImageBlockIds.push(block.block_id);
      }
    }
  }

  for (const block of blocks) {
    if (block.block_type === 27 && block.block_id && !visited.has(block.block_id)) {
      visited.add(block.block_id);
      orderedImageBlockIds.push(block.block_id);
    }
  }

  return orderedImageBlockIds;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function normalizeImageUrlForMatch(url) {
  const parsed = parseMarkdownImageTarget(url);
  return safeDecodeURIComponent(parsed).replace(/\\/g, '/').replace(/^\.\//, '');
}

function buildImageByBlockId(data, blocks, firstLevelBlockIds, content, baseDir, unmatchedImages = []) {
  const blockById = new Map(blocks.map((block) => [block.block_id, block]).filter(([id]) => id));
  const orderedImageBlockIds = collectImageBlockIdsInDocumentOrder(firstLevelBlockIds, blocks);
  const imageRefs = extractMarkdownImages(content, baseDir);
  const refEntries = imageRefs.map((ref) => ({ ref, used: false }));
  const refsByUrl = new Map();

  for (const entry of refEntries) {
    const key = normalizeImageUrlForMatch(entry.ref.url);
    if (!refsByUrl.has(key)) refsByUrl.set(key, []);
    refsByUrl.get(key).push(entry);
  }

  const urlByBlockId = new Map();
  for (const item of data.block_id_to_image_urls || []) {
    if (item?.block_id && typeof item.image_url === 'string' && item.image_url.trim()) {
      urlByBlockId.set(item.block_id, item.image_url.trim());
    }
  }

  const resolved = new Map();

  for (const blockId of orderedImageBlockIds) {
    const convertedUrl = urlByBlockId.get(blockId);
    if (!convertedUrl) continue;

    const block = blockById.get(blockId);
    const captionAlt = block?.image?.caption?.content || '';
    const key = normalizeImageUrlForMatch(convertedUrl);
    const candidates = refsByUrl.get(key) || [];
    const matchedEntry = candidates.find((entry) => !entry.used);

    if (matchedEntry) {
      matchedEntry.used = true;
      resolved.set(blockId, {
        url: matchedEntry.ref.url,
        alt: matchedEntry.ref.alt || captionAlt,
        baseDir: matchedEntry.ref.baseDir,
      });
    } else {
      resolved.set(blockId, {
        url: parseMarkdownImageTarget(convertedUrl),
        alt: captionAlt,
        baseDir,
      });
    }
  }

  const remainingRefs = refEntries.filter((entry) => !entry.used).map((entry) => entry.ref);
  const unmappedBlockIds = orderedImageBlockIds.filter((blockId) => !resolved.has(blockId));
  if (unmappedBlockIds.length > 0) {
    if (unmappedBlockIds.length !== remainingRefs.length) {
      warn(
        '飞书转换结果中的未映射图片块数量 (' + unmappedBlockIds.length +
        ') 与 Markdown 剩余图片数量 (' + remainingRefs.length + ') 不一致，按文档顺序兜底匹配'
      );
    }
    for (let i = 0; i < unmappedBlockIds.length; i++) {
      const image = remainingRefs[i];
      if (image) {
        resolved.set(unmappedBlockIds[i], image);
      }
    }
  }

  for (const ref of remainingRefs.slice(unmappedBlockIds.length)) unmatchedImages.push(ref.url);

  const imageByBlockId = new Map();
  for (const blockId of orderedImageBlockIds) {
    if (resolved.has(blockId)) {
      imageByBlockId.set(blockId, resolved.get(blockId));
    }
  }
  return imageByBlockId;
}

function resolveChunkImageBindings(chunk, res, imageByBlockId, usedRealBlockIds) {
  const chunkImageTempIds = chunk.descendants
    .filter((block) => block.block_type === 27 && block.block_id && imageByBlockId.has(block.block_id))
    .map((block) => block.block_id);
  if (chunkImageTempIds.length === 0) return [];

  const relationMap = new Map();
  for (const relation of res.data?.block_id_relations || []) {
    if (relation?.temporary_block_id && relation?.block_id) {
      relationMap.set(relation.temporary_block_id, relation.block_id);
    }
  }

  const bindings = [];
  if (relationMap.size > 0) {
    for (const tempId of chunkImageTempIds) {
      const realBlockId = relationMap.get(tempId);
      const image = imageByBlockId.get(tempId);
      if (!realBlockId) {
        throw new Error('图片块创建成功但 block_id_relations 缺少映射 (' + tempId + '): ' + image.url);
      }
      if (usedRealBlockIds.has(realBlockId)) {
        throw new Error('图片块映射冲突，重复的 block_id (' + realBlockId + '): ' + image.url);
      }
      usedRealBlockIds.add(realBlockId);
      bindings.push({ realBlockId, image });
    }
    return bindings;
  }

  const createdChildren = res.data?.children || [];
  const createdImageIds = collectImageBlockIdsInDocumentOrder([], createdChildren)
    .filter((id) => !usedRealBlockIds.has(id));
  if (createdImageIds.length !== chunkImageTempIds.length) {
    throw new Error(
      '图片块创建成功但未返回 block_id_relations，且返回的图片块数量 (' + createdImageIds.length +
      ') 与预期 (' + chunkImageTempIds.length + ') 不一致'
    );
  }

  for (let i = 0; i < chunkImageTempIds.length; i++) {
    const tempId = chunkImageTempIds[i];
    const realBlockId = createdImageIds[i];
    const image = imageByBlockId.get(tempId);
    usedRealBlockIds.add(realBlockId);
    bindings.push({ realBlockId, image });
  }
  return bindings;
}

function chunkConvertedBlocks(firstLevelBlockIds, blocks) {
  const maxDescendantsPerRequest = 1000;
  const maxImagesPerRequest = 20;
  const blockById = new Map(blocks.map((block) => [block.block_id, block]).filter(([id]) => id));
  const chunks = [];
  let currentChildren = [];
  let currentOrderedIds = [];
  let currentIds = new Set();
  let currentImageCount = 0;

  const flush = () => {
    if (!currentChildren.length) return;
    chunks.push({
      childrenId: currentChildren,
      descendants: currentOrderedIds.map((id) => blockById.get(id)).filter(Boolean),
    });
    currentChildren = [];
    currentOrderedIds = [];
    currentIds = new Set();
    currentImageCount = 0;
  };

  for (const blockId of firstLevelBlockIds) {
    const subtreeIds = collectConvertedSubtreeIds(blockId, blockById);
    if (!subtreeIds.length) continue;

    const subtreeImageCount = subtreeIds.filter((id) => blockById.get(id)?.block_type === 27).length;
    if (
      currentIds.size > 0 &&
      (currentIds.size + subtreeIds.length > maxDescendantsPerRequest ||
        currentImageCount + subtreeImageCount > maxImagesPerRequest)
    ) {
      flush();
    }

    if (subtreeIds.length > maxDescendantsPerRequest) {
      warn('单个顶层块超过飞书单次写入限制，尝试单独写入: ' + blockId + ' (' + subtreeIds.length + ' blocks)');
    }
    if (subtreeImageCount > maxImagesPerRequest) {
      warn('单个顶层块包含图片数超过飞书单次写入上限，尝试单独写入: ' + blockId + ' (' + subtreeImageCount + ' images)');
    }

    currentChildren.push(blockId);
    for (const id of subtreeIds) {
      if (!currentIds.has(id)) {
        currentIds.add(id);
        currentOrderedIds.push(id);
      }
    }
    currentImageCount += subtreeImageCount;
  }

  flush();
  return chunks;
}

function collectConvertedSubtreeIds(blockId, blockById, visited = new Set()) {
  if (!blockId || visited.has(blockId)) return [];
  visited.add(blockId);

  const block = blockById.get(blockId);
  if (!block) return [];

  const ids = [blockId];
  for (const childId of block.children || []) {
    ids.push(...collectConvertedSubtreeIds(childId, blockById, visited));
  }
  return ids;
}

function updateFenceState(line, fenceState) {
  if (!fenceState) {
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!openMatch) return { nextFence: null, isFenceLine: false };
    const marker = openMatch[1];
    const info = openMatch[2];
    if (marker[0] === '`' && info.includes('`')) {
      return { nextFence: null, isFenceLine: false };
    }
    return {
      nextFence: { char: marker[0], length: marker.length },
      isFenceLine: true,
    };
  }

  const closeRegex = new RegExp(`^ {0,3}${fenceState.char}{${fenceState.length},}[ \\t]*$`);
  if (closeRegex.test(line)) {
    return { nextFence: null, isFenceLine: true };
  }
  return { nextFence: fenceState, isFenceLine: false };
}

function maskInlineCode(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i];
      i++;
      continue;
    }
    let tickEnd = i;
    while (tickEnd < line.length && line[tickEnd] === '`') tickEnd++;
    const tickLen = tickEnd - i;
    const ticks = line.slice(i, tickEnd);
    let closeIdx = -1;
    let searchPos = tickEnd;
    while (searchPos < line.length) {
      const found = line.indexOf(ticks, searchPos);
      if (found === -1) break;
      const beforeOk = found === 0 || line[found - 1] !== '`';
      const afterOk = found + tickLen >= line.length || line[found + tickLen] !== '`';
      if (beforeOk && afterOk) {
        closeIdx = found;
        break;
      }
      searchPos = found + 1;
    }
    if (closeIdx !== -1) {
      out += ' '.repeat(closeIdx + tickLen - i);
      i = closeIdx + tickLen;
    } else {
      out += ticks;
      i = tickEnd;
    }
  }
  return out;
}

// 预览、缓存和上传共用同一套识别规则。记录 URL 在原文中的位置，保留标题和换行。
function findMarkdownImageLinks(markdown) {
  const links = [];
  const parts = String(markdown || '').split(/(\r?\n)/);
  let fenceState = null;
  let offset = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const lineStart = offset;
    offset += line.length + (parts[i + 1]?.length || 0);
    const { nextFence, isFenceLine } = updateFenceState(line, fenceState);
    fenceState = nextFence;
    if (isFenceLine || fenceState) continue;

    for (const match of maskInlineCode(line).matchAll(markdownImageRegex())) {
      const altStart = match.index + 2;
      const targetStart = altStart + match[1].length + 2;
      const target = line.slice(targetStart, targetStart + match[2].length);
      const url = parseMarkdownImageTarget(target);
      links.push({
        url,
        alt: line.slice(altStart, altStart + match[1].length).trim(),
        start: lineStart + targetStart + target.indexOf(url),
      });
    }
  }
  return links;
}

function extractMarkdownImages(markdown, baseDir) {
  return findMarkdownImageLinks(markdown).map(({ url, alt }) => ({ url, alt, baseDir }));
}

/**
 * 获取目录结构
 */
function isSupportedFile(fileName) {
  return fileName.endsWith('.md') || fileName.endsWith('.csv');
}

function csvToMarkdownTable(csv) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let hasContent = false;
  let colCount = 0;

  function finishCell() {
    row.push(cell.trim().replace(/\|/g, '\\|'));
    cell = '';
  }

  // 按字符解析整个 CSV，保留引号内的逗号，并将单元格内换行压成空格。
  const text = csv.replace(/\r\n?/g, '\n');
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === undefined || (ch === '\n' && !inQuotes)) {
      if (hasContent) {
        finishCell();
        colCount = Math.max(colCount, row.length);
        rows.push(row);
      }
      row = [];
      cell = '';
      hasContent = false;
      continue;
    }

    if (ch.trim()) hasContent = true;
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      finishCell();
    } else {
      cell += ch === '\n' ? ' ' : ch;
    }
  }

  if (!rows.length) return '';
  for (const row of rows) {
    while (row.length < colCount) row.push('');
  }

  const mdLines = [];
  mdLines.push('| ' + rows[0].join(' | ') + ' |');
  mdLines.push('| ' + rows[0].map(() => '---').join(' | ') + ' |');
  for (let i = 1; i < rows.length; i++) {
    mdLines.push('| ' + rows[i].join(' | ') + ' |');
  }
  return mdLines.join('\n');
}

function sortedEntries(dirPath) {
  return fs.readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

async function getDirectoryStructure(dirPath) {
  const items = [];
  const entries = sortedEntries(dirPath);

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name.startsWith('node_modules') || entry.name === CONFIG.imageAssetDir) continue;

      const children = await getDirectoryStructure(fullPath);
      if (children.length > 0) {
        items.push({
          type: 'folder',
          name: entry.name,
          fullPath: fullPath,
          children: children,
        });
      }
    } else if (entry.isFile() && isSupportedFile(entry.name)) {
      items.push({
        type: 'file',
        name: entry.name,
        fullPath: fullPath,
      });
    }
  }

  return items;
}

function getMarkdownFiles(dirPath, skipDirPath) {
  const files = [];
  const entries = sortedEntries(dirPath);
  const resolvedSkipDir = skipDirPath ? path.resolve(skipDirPath) : '';

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const resolvedPath = path.resolve(fullPath);

    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name.startsWith('node_modules') || entry.name === CONFIG.imageAssetDir) continue;
      if (resolvedSkipDir && resolvedPath === resolvedSkipDir) continue;
      files.push(...getMarkdownFiles(fullPath, skipDirPath));
    } else if (entry.isFile() && isSupportedFile(entry.name)) {
      files.push(fullPath);
    }
  }

  return files;
}

function readDocument(filePath) {
  const text = fs.readFileSync(filePath, 'utf-8');
  return filePath.endsWith('.csv') ? csvToMarkdownTable(text) : text;
}

async function prepareDocument(filePath, { assetRoot, cache, rewriteMarkdown, imageFailures }) {
  const original = readDocument(filePath);
  const stats = {
    imagesFound: 0, remoteImages: 0, localImages: 0,
    imagesDownloaded: 0, imagesReused: 0, imagesCached: 0,
    imageFailures,
  };
  const content = await rewriteMarkdownImageLinks(original, filePath, assetRoot, cache, stats);
  if (rewriteMarkdown && filePath.endsWith('.md') && content !== original) {
    fs.writeFileSync(filePath, content);
  }
  if (stats.remoteImages) {
    info('  远程图片 ' + stats.remoteImages + ' 张，下载 ' + stats.imagesDownloaded +
      ' 张，复用 ' + (stats.imagesReused + stats.imagesCached) + ' 张');
  }
  return content;
}

async function rewriteMarkdownImageLinks(markdown, filePath, assetRoot, cache, stats) {
  const links = findMarkdownImageLinks(markdown);
  const remote = links.filter((link) => isRemoteUrl(link.url));
  stats.imagesFound += links.length;
  stats.localImages += links.length - remote.length;
  stats.remoteImages += remote.length;

  const failedUrls = new Set();
  let output = '';
  let lastIndex = 0;
  for (const [i, { url, start }] of remote.entries()) {
    logProgress('缓存图片', i + 1, remote.length);
    if (failedUrls.has(url)) continue;
    try {
      const localPath = await getLocalImageForUrl(url, assetRoot, cache, stats);
      const relativePath = toMarkdownPath(path.relative(path.dirname(filePath), localPath));
      output += markdown.slice(lastIndex, start) + relativePath;
      lastIndex = start + url.length;
    } catch (e) {
      failedUrls.add(url);
      recordImageFailure(stats.imageFailures ??= [], url, '下载或缓存失败：' + getApiErrorMessage(e));
    }
  }
  return output + markdown.slice(lastIndex);
}

async function getLocalImageForUrl(imageUrl, assetRoot, cache, stats) {
  if (cache.has(imageUrl)) {
    stats.imagesCached++;
    return cache.get(imageUrl);
  }

  // 没有扩展名的 URL 可能曾根据 Content-Type 存为其他格式。
  const expected = buildLocalImagePath(imageUrl, {}, assetRoot);
  const candidates = new Set([expected]);
  if (!path.extname(new URL(imageUrl).pathname)) {
    const stem = expected.slice(0, -path.extname(expected).length);
    for (const ext of Object.values(imageExtensions)) candidates.add(stem + ext);
  }
  for (const cached of candidates) {
    const stat = fs.statSync(cached, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) continue;
    stats.imagesReused++;
    cache.set(imageUrl, cached);
    return cached;
  }

  const payload = await loadRemoteImagePayload(imageUrl);
  const localPath = buildLocalImagePath(imageUrl, payload, assetRoot);
  fs.mkdirSync(assetRoot, { recursive: true });
  fs.writeFileSync(localPath, payload.buffer);
  stats.imagesDownloaded++;
  cache.set(imageUrl, localPath);
  return localPath;
}

function buildLocalImagePath(imageUrl, payload, assetRoot) {
  const sourceName = fileNameFromUrl(imageUrl, payload.contentType);
  const ext = path.extname(sourceName) || '.png';
  const stem = sanitizeFileName(path.basename(sourceName, ext)).slice(0, 80) || 'image';
  const hash = crypto.createHash('sha1').update(imageUrl).digest('hex').slice(0, 12);
  return path.join(assetRoot, `${stem}-${hash}${ext}`);
}

function parseMarkdownImageTarget(rawTarget) {
  const target = String(rawTarget || '').trim();
  const enclosed = target.match(/^<([^>]+)>(?:\s+["'][^"']*["'])?$/);
  if (enclosed) return enclosed[1].trim();
  const titleMatch = target.match(/^(\S+)\s+["'][^"']*["']$/);
  return titleMatch ? titleMatch[1] : target;
}

function isRemoteUrl(value) {
  return /^https?:\/\//i.test(value);
}

function toMarkdownPath(filePath) {
  return filePath.split(path.sep).join('/').replace(/[%\s#()]/g, (ch) =>
    ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch)
  );
}

function markdownImageRegex() {
  return /!\[([^\]]*)\]\(([^)]+)\)/g;
}

async function loadImagePayload(imageUrl, baseDir) {
  if (isRemoteUrl(imageUrl)) {
    return loadRemoteImagePayload(imageUrl);
  }

  const imagePath = path.isAbsolute(imageUrl)
    ? imageUrl
    : path.resolve(baseDir, safeDecodeURIComponent(imageUrl));

  if (fs.statSync(imagePath).size > maxImageBytes) throw new Error('图片超过 20MB');
  const buffer = fs.readFileSync(imagePath);
  return {
    buffer,
    size: buffer.length,
    fileName: sanitizeFileName(path.basename(imagePath)) || 'image.png',
  };
}

async function loadRemoteImagePayload(imageUrl) {
  const res = await axios.get(imageUrl, {
    responseType: 'arraybuffer',
    timeout: 30000,
    maxContentLength: maxImageBytes,
    headers: {
      'User-Agent': 'Mozilla/5.0 yuque-exporter-feishu-uploader',
      'Referer': 'https://www.yuque.com/',
    },
  });
  const buffer = Buffer.from(res.data);
  if (!buffer.length) throw new Error('下载的图片为空');
  return {
    buffer,
    size: buffer.length,
    fileName: fileNameFromUrl(imageUrl, res.headers?.['content-type']),
    contentType: res.headers?.['content-type'],
  };
}

const imageExtensions = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
};

function fileNameFromUrl(imageUrl, contentType) {
  let parsedName = '';
  try {
    parsedName = path.basename(new URL(imageUrl).pathname);
  } catch (e) {
    parsedName = '';
  }

  parsedName = sanitizeFileName(safeDecodeURIComponent(parsedName));
  if (path.extname(parsedName)) return parsedName;

  return (parsedName || 'image') + (imageExtensions[String(contentType || '').split(';')[0]] || '.png');
}

function sanitizeFileName(fileName) {
  return String(fileName || '').replace(/[\\/:*?"<>|]/g, '_');
}

function extractAuthCode(input) {
  const value = String(input || '').trim();
  try {
    const parsedUrl = new URL(value);
    return parsedUrl.searchParams.get('code') || value;
  } catch (e) {
    return value;
  }
}

async function scanTarget(targetPath, dryRun) {
  const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
  if (!stat) throw new Error('文件或目录不存在: ' + targetPath);
  if (!stat.isDirectory() && !(stat.isFile() && isSupportedFile(targetPath))) {
    throw new Error('请选择 .md、.csv 文件或目录: ' + targetPath);
  }

  const root = stat.isDirectory() ? targetPath : path.dirname(targetPath);
  const structure = stat.isDirectory()
    ? await getDirectoryStructure(root)
    : [{ type: 'file', name: path.basename(targetPath), fullPath: targetPath }];
  let totalFiles = 0;
  let remoteImages = 0;
  let localImages = 0;
  function visit(items, depth) {
    for (const item of items) {
      if (dryRun) console.log('  '.repeat(depth) + item.name + (item.type === 'folder' ? '/' : ''));
      if (item.type === 'folder') {
        visit(item.children, depth + 1);
      } else {
        totalFiles++;
        if (!dryRun) continue;
        const images = extractMarkdownImages(readDocument(item.fullPath), path.dirname(item.fullPath));
        for (const image of images) {
          if (isRemoteUrl(image.url)) remoteImages++;
          else localImages++;
        }
      }
    }
  }

  info((dryRun ? '仅预览（不联网、不写文件）: ' : '扫描: ') + root);
  visit(structure, 1);
  info('共 ' + totalFiles + ' 个文档' +
    (dryRun ? '，远程图片 ' + remoteImages + ' 张，本地图片 ' + localImages + ' 张' : ''));
  return { root, structure, totalFiles };
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) return printHelp();

  const targetPath = options.targetPath
    ? path.resolve(options.targetPath)
    : path.resolve(__dirname, CONFIG.markdownDir);
  const target = await scanTarget(targetPath, options.dryRun);
  if (options.dryRun || !target.totalFiles) return;

  if (!CONFIG.appId || !CONFIG.appSecret || !CONFIG.wikiSpaceId) {
    throw new Error('请在 .env 中配置 FEISHU_APP_ID、FEISHU_APP_SECRET 和 FEISHU_WIKI_SPACE_ID');
  }

  if (CONFIG.wikiParentNodeToken) {
    info('目标父节点: ' + CONFIG.wikiParentNodeToken);
  } else {
    warn('未配置 FEISHU_WIKI_PARENT_NODE_TOKEN，将上传到知识库根部');
  }

  const api = new FeishuApi(CONFIG.appId, CONFIG.appSecret);

  if (await api.loadUserToken()) {
    info('已加载保存的 user_access_token');
  } else {
    console.log('\n' + colors.yellow + '========================================');
    console.log('需要飞书账号授权，请按以下步骤操作：');
    console.log('========================================' + colors.reset);
    console.log('\n1. 点击下面的链接完成授权：\n');
    console.log(colors.green + api.getAuthUrl() + colors.reset + '\n');
    console.log('2. 授权后，把跳转 URL 中 code= 后面的内容粘贴过来\n');

    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const code = await new Promise(resolve => rl.question('请输入授权码: ', resolve));
    rl.close();

    if (!code) throw new Error('未提供授权码，退出');
    const tokenData = await api.getUserAccessToken(extractAuthCode(code));
    api.saveUserToken(tokenData);
    success('user_access_token 获取成功');
  }

  const stats = await uploadDocuments(api, target, options);
  if (stats.failed || stats.incomplete.length) process.exitCode = 1;
}

function checkFatalError(e) {
  if (e instanceof UserAuthorizationError) throw e;
  if (isMissingAuthScopeError(e)) throw new Error(getMissingAuthScopeHint(e));
  if (isNodePermissionError(e)) {
    throw new Error('目标 Wiki 节点权限不足，需要当前飞书授权用户拥有编辑权限');
  }
}

async function uploadDocuments(api, { structure, root, totalFiles }, options) {
  const assetRoot = path.join(root, CONFIG.imageAssetDir);
  const cache = new Map();
  let currentFile = 0;
  if (options.reuploadExisting) {
    warn('已开启覆盖重传：复用已有文档时会先写入新内容，成功后删除旧内容');
  }
  const stats = {
    foldersCreated: 0, foldersReused: 0, filesUploaded: 0,
    filesReuploaded: 0, filesSkipped: 0, failed: 0, incomplete: [],
  };

  async function uploadItems(items, parentToken, depth = 0) {
    for (const item of items) {
      if (item.type === 'folder') {
        const folderTitle = item.name;
        info('准备目录节点: ' + folderTitle);
        let newNodeToken = parentToken;

        try {
          const result = await api.getOrCreateWikiNode(folderTitle, parentToken, CONFIG.wikiSpaceId);
          newNodeToken = result.node.node_token;
          if (result.reused) {
            stats.foldersReused++;
            info('复用目录节点: ' + folderTitle);
          } else {
            stats.foldersCreated++;
            success('创建成功: ' + folderTitle);
          }
        } catch (e) {
          stats.failed++;
          checkFatalError(e);
          warn('创建文件夹失败，将在当前目录创建: ' + getApiErrorMessage(e));
        }

        await uploadItems(item.children, newNodeToken, depth + 1);
        continue;
      }

      const title = item.name.replace(/\.(md|csv)$/, '');
      const prefix = '  '.repeat(depth);
      const imageFailures = [];
      info(prefix + '[' + (++currentFile) + '/' + totalFiles + '] 上传: ' + title);

      try {
        const doc = await api.getOrCreateDoc(title, parentToken, CONFIG.wikiSpaceId);
        const hasContent = doc.reused && (await api.getDocBlocks(doc.documentToken)).length > 1;
        if (hasContent && !options.reuploadExisting) {
          stats.filesSkipped++;
          info(prefix + '跳过已有内容: ' + title);
          continue;
        }

        const content = await prepareDocument(item.fullPath, {
          assetRoot, cache, rewriteMarkdown: options.rewriteMarkdown, imageFailures,
        });
        const markdownOptions = { baseDir: path.dirname(item.fullPath), imageFailures };
        if (hasContent) {
          info(prefix + '覆盖已有内容: ' + title);
          await api.replaceMarkdownContent(doc.documentToken, content, markdownOptions);
        } else {
          await api.writeMarkdownContent(doc.documentToken, content, markdownOptions);
        }

        if (!imageFailures.length) {
          stats.filesUploaded++;
          if (hasContent) stats.filesReuploaded++;
          success(prefix + '上传成功: ' + title);
        }
      } catch (e) {
        stats.failed++;
        checkFatalError(e);
        error(prefix + '上传失败 ' + title + ': ' + getApiErrorMessage(e));
      } finally {
        if (imageFailures.length) {
          stats.incomplete.push({ file: path.relative(root, item.fullPath), imageFailures });
        }
      }
    }
  }

  try {
    await uploadItems(structure, CONFIG.wikiParentNodeToken);
  } finally {
    info('上传结束：创建 ' + stats.foldersCreated + ' 个目录节点，复用 ' + stats.foldersReused +
      ' 个目录节点，完整上传 ' + stats.filesUploaded + ' 个文档（含覆盖重传 ' + stats.filesReuploaded +
      ' 个），跳过 ' + stats.filesSkipped + ' 个已有文档，失败 ' + stats.failed + ' 项');
    if (stats.incomplete.length) {
      warn(stats.incomplete.length + ' 个文档的图片未完整上传，修复后可用 --reupload-existing 重传：');
      for (const { file, imageFailures } of stats.incomplete) {
        warn('  ' + file);
        for (const { url, reason } of imageFailures) warn('    ' + url + ' — ' + reason);
      }
    }
  }
  return stats;
}

if (require.main === module) {
  main().catch(e => {
    error(getApiErrorMessage(e));
    if (e instanceof UserAuthorizationError) {
      info('请移走 ' + CONFIG.userTokenFile + ' 后重新运行上传命令以完成授权');
    }
    process.exitCode = 1;
  });
}

module.exports = {
  parseCliArgs,
  withRetry,
  retryAfterMs,
  csvToMarkdownTable,
  getDirectoryStructure,
  getMarkdownFiles,
  scanTarget,
  uploadDocuments,
  FeishuApi,
  normalizeMarkdownForConvert,
  normalizeConvertedBlock,
  getFirstLevelBlockIds,
  collectImageBlockIdsInDocumentOrder,
  buildImageByBlockId,
  resolveChunkImageBindings,
  chunkConvertedBlocks,
  findMarkdownImageLinks,
  extractMarkdownImages,
  rewriteMarkdownImageLinks,
  buildLocalImagePath,
  parseMarkdownImageTarget,
  maskInlineCode,
  updateFenceState,
};
