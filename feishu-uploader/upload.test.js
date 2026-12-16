const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const axios = require('axios');
const {
  parseCliArgs,
  withRetry,
  retryAfterMs,
  csvToMarkdownTable,
  getDirectoryStructure,
  getMarkdownFiles,
  scanTarget,
  uploadDocuments,
  FeishuApi,
  buildImageByBlockId,
  chunkConvertedBlocks,
  extractMarkdownImages,
  rewriteMarkdownImageLinks,
} = require('./upload');

function createMockApi({ convertResponse, onDescendantCreate }) {
  const api = Object.create(FeishuApi.prototype);
  api.userToken = null;
  api.getRootBlock = async () => ({ block_id: 'root_block' });
  const uploadedBindings = [];
  api.uploadAndBindImage = async (documentId, realBlockId, image) => {
    uploadedBindings.push({ documentId, realBlockId, image });
  };
  api.client = {
    docx: {
      document: {
        convert: async () => ({ data: convertResponse }),
      },
      documentBlockDescendant: {
        create: async (payload) => onDescendantCreate(payload),
      },
    },
  };
  return { api, uploadedBindings };
}

test('maps images accurately using block_id_to_image_urls even when data.blocks is shuffled', async () => {
  const markdown = [
    '# Title',
    '![first](_images/img1.png)',
    '1. list item',
    '![second](_images/img2.png)',
    '![dup-a](_images/img1.png)',
    '![third](_images/img3.png)',
  ].join('\n\n');

  // Deliberately scramble data.blocks order (as Feishu convert API can return)
  const convertResponse = {
    first_level_block_ids: ['b_title', 'b_img1', 'b_list', 'b_img1_dup', 'b_img3'],
    blocks: [
      { block_id: 'b_img3', block_type: 27, parent_id: '', image: {} },
      { block_id: 'b_img2', block_type: 27, parent_id: '', image: {} },
      { block_id: 'b_img1_dup', block_type: 27, parent_id: '', image: {} },
      { block_id: 'b_title', block_type: 3, parent_id: '', heading1: { elements: [] } },
      { block_id: 'b_list', block_type: 13, parent_id: '', children: ['b_img2'], ordered: { elements: [] } },
      { block_id: 'b_img1', block_type: 27, parent_id: '', image: {} },
    ],
    block_id_to_image_urls: [
      { block_id: 'b_img3', image_url: './_images/img3.png' },
      { block_id: 'b_img1', image_url: '_images/img1.png' },
      { block_id: 'b_img2', image_url: '_images/img2.png' },
      { block_id: 'b_img1_dup', image_url: '_images/img1.png' },
    ],
  };

  const { api, uploadedBindings } = createMockApi({
    convertResponse,
    onDescendantCreate: ({ data }) => ({
      data: {
        block_id_relations: data.descendants.map((b) => ({
          temporary_block_id: b.block_id,
          block_id: 'real_' + b.block_id,
        })),
      },
    }),
  });

  await api.writeMarkdownContent('doc_1', markdown, { baseDir: '/docs' });

  assert.deepEqual(
    uploadedBindings.map(({ realBlockId, image }) => ({
      realBlockId,
      url: image.url,
      alt: image.alt,
    })),
    [
      { realBlockId: 'real_b_img1', url: '_images/img1.png', alt: 'first' },
      { realBlockId: 'real_b_img2', url: '_images/img2.png', alt: 'second' },
      { realBlockId: 'real_b_img1_dup', url: '_images/img1.png', alt: 'dup-a' },
      { realBlockId: 'real_b_img3', url: '_images/img3.png', alt: 'third' },
    ]
  );
});

test('falls back to document DFS order (first_level_block_ids) when block_id_to_image_urls is absent', () => {
  const markdown = [
    '![img1](_images/a.png)',
    '![img2](_images/b.png)',
    '![img3](_images/c.png)',
  ].join('\n\n');

  const blocks = [
    { block_id: 'b_img3', block_type: 27, parent_id: '', image: {} },
    { block_id: 'b_img2', block_type: 27, parent_id: '', image: {} },
    { block_id: 'b_img1', block_type: 27, parent_id: '', image: {} },
    { block_id: 'b_parent', block_type: 12, parent_id: '', children: ['b_img2'] },
  ];
  const firstLevelBlockIds = ['b_img1', 'b_parent', 'b_img3'];

  const imageByBlockId = buildImageByBlockId({}, blocks, firstLevelBlockIds, markdown, '/docs');
  assert.deepEqual(
    Array.from(imageByBlockId.entries()).map(([id, img]) => [id, img.url, img.alt]),
    [
      ['b_img1', '_images/a.png', 'img1'],
      ['b_img2', '_images/b.png', 'img2'],
      ['b_img3', '_images/c.png', 'img3'],
    ]
  );
});

test('does not shift subsequent images when Feishu skips an image or adds an HTML img', () => {
  const markdown = [
    '![dropped](_images/dropped.png)',
    '![kept1](_images/kept1.png)',
    '<img src="_images/html.png" />',
    '![kept2](_images/kept2.png)',
  ].join('\n\n');

  const blocks = [
    { block_id: 'b_kept2', block_type: 27, parent_id: '', image: {} },
    { block_id: 'b_html', block_type: 27, parent_id: '', image: {} },
    { block_id: 'b_kept1', block_type: 27, parent_id: '', image: {} },
  ];
  const data = {
    block_id_to_image_urls: [
      { block_id: 'b_kept1', image_url: '_images/kept1.png' },
      { block_id: 'b_html', image_url: '_images/html.png' },
      { block_id: 'b_kept2', image_url: '_images/kept2.png' },
    ],
  };

  const imageByBlockId = buildImageByBlockId(
    data,
    blocks,
    ['b_kept1', 'b_html', 'b_kept2'],
    markdown,
    '/docs'
  );
  assert.deepEqual(
    Array.from(imageByBlockId.entries()).map(([id, img]) => [id, img.url]),
    [
      ['b_kept1', '_images/kept1.png'],
      ['b_html', '_images/html.png'],
      ['b_kept2', '_images/kept2.png'],
    ]
  );
});

test('fails fast instead of overwriting another image when block_id_relations is incomplete', async () => {
  const markdown = '![](_images/1.png)\n\n![](_images/2.png)';
  const convertResponse = {
    first_level_block_ids: ['t1', 't2'],
    blocks: [
      { block_id: 't1', block_type: 27, image: {} },
      { block_id: 't2', block_type: 27, image: {} },
    ],
    block_id_to_image_urls: [
      { block_id: 't1', image_url: '_images/1.png' },
      { block_id: 't2', image_url: '_images/2.png' },
    ],
  };

  const { api } = createMockApi({
    convertResponse,
    onDescendantCreate: () => ({
      data: {
        children: [
          { block_id: 'r1', block_type: 27 },
          { block_id: 'r2', block_type: 27 },
        ],
        // Missing t2 mapping
        block_id_relations: [{ temporary_block_id: 't1', block_id: 'r1' }],
      },
    }),
  });

  await assert.rejects(
    () => api.writeMarkdownContent('doc_1', markdown, { baseDir: '/docs' }),
    /block_id_relations 缺少映射/
  );
});

test('chunks large documents by both 1000 blocks and 20 images, preserving order across chunks', async () => {
  const totalImages = 169;
  const lines = [];
  const firstLevelBlockIds = [];
  const blocks = [];
  const blockIdToImageUrls = [];

  for (let i = 0; i < totalImages; i++) {
    const textId = `txt_${i}`;
    const imgId = `img_${i}`;
    const url = `_images/pic_${i}.png`;
    lines.push(`Section ${i}\n\n![](${url})`);
    firstLevelBlockIds.push(textId, imgId);
    blocks.push({ block_id: textId, block_type: 2, parent_id: '', text: { elements: [] } });
    blocks.push({ block_id: imgId, block_type: 27, parent_id: '', image: {} });
    blockIdToImageUrls.push({ block_id: imgId, image_url: url });
  }

  // Shuffle blocks deterministically to simulate unordered Feishu response
  const shuffledBlocks = [...blocks].reverse();
  const observedIndexes = [];
  const observedImageCounts = [];

  const { api, uploadedBindings } = createMockApi({
    convertResponse: {
      first_level_block_ids: firstLevelBlockIds,
      blocks: shuffledBlocks,
      block_id_to_image_urls: blockIdToImageUrls,
    },
    onDescendantCreate: ({ data }) => {
      observedIndexes.push(data.index);
      observedImageCounts.push(data.descendants.filter((b) => b.block_type === 27).length);
      return {
        data: {
          block_id_relations: data.descendants.map((b) => ({
            temporary_block_id: b.block_id,
            block_id: 'real_' + b.block_id,
          })),
        },
      };
    },
  });

  await api.writeMarkdownContent('doc_large', lines.join('\n\n'), { baseDir: '/docs', index: 0 });

  assert.equal(uploadedBindings.length, totalImages);
  assert.ok(observedImageCounts.every((count) => count <= 20), 'each chunk must have <= 20 images');
  assert.equal(observedImageCounts.length, Math.ceil(totalImages / 20));
  // Non-negative insert index must advance monotonically across chunks
  for (let i = 1; i < observedIndexes.length; i++) {
    assert.ok(observedIndexes[i] > observedIndexes[i - 1]);
  }
  for (let i = 0; i < totalImages; i++) {
    assert.equal(uploadedBindings[i].realBlockId, `real_img_${i}`);
    assert.equal(uploadedBindings[i].image.url, `_images/pic_${i}.png`);
  }
});

test('chunkConvertedBlocks outputs descendants in DFS parent-before-child order', () => {
  const blocks = [
    { block_id: 'child_2', block_type: 27, parent_id: '', image: {} },
    { block_id: 'child_1', block_type: 2, parent_id: '' },
    { block_id: 'root_1', block_type: 12, parent_id: '', children: ['child_1', 'child_2'] },
  ];

  const chunks = chunkConvertedBlocks(['root_1'], blocks);
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0].childrenId, ['root_1']);
  assert.deepEqual(
    chunks[0].descendants.map((b) => b.block_id),
    ['root_1', 'child_1', 'child_2']
  );
});

test('extractMarkdownImages and rewriteMarkdownImageLinks ignore fenced and inline code', async () => {
  const markdown = [
    'Inline code `![ignored1](https://example.com/1.png)` and real ![`real1`](https://example.com/real1.png)',
    '````markdown',
    '```',
    '![ignored2](https://example.com/2.png)',
    '```',
    '````',
    '~~~',
    '![ignored3](https://example.com/3.png)',
    '~~~',
    '![real2](_images/local.png)',
  ].join('\n');

  const extracted = extractMarkdownImages(markdown, '/docs');
  assert.deepEqual(
    extracted.map((img) => ({ url: img.url, alt: img.alt })),
    [
      { url: 'https://example.com/real1.png', alt: '`real1`' },
      { url: '_images/local.png', alt: 'real2' },
    ]
  );

  const cache = new Map([['https://example.com/real1.png', '/docs/_images/real1-abc.png']]);
  const stats = { imagesFound: 0, remoteImages: 0, localImages: 0, imagesCached: 0 };
  const rewritten = await rewriteMarkdownImageLinks(markdown, '/docs/doc.md', '/docs/_images', cache, stats);

  assert.ok(rewritten.includes('`![ignored1](https://example.com/1.png)`'));
  assert.ok(rewritten.includes('![`real1`](_images/real1-abc.png)'));
  assert.ok(rewritten.includes('![ignored2](https://example.com/2.png)'));
  assert.ok(rewritten.includes('![ignored3](https://example.com/3.png)'));
  assert.equal(stats.imagesFound, 2);
  assert.equal(stats.remoteImages, 1);
  assert.equal(stats.localImages, 1);
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-uploader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseCliArgs accepts a file or directory with flags in any order', () => {
  assert.deepEqual(parseCliArgs(['--dry-run', './美年大健康项目-01.md', '--overwrite', '--rewrite-markdown']), {
    targetPath: './美年大健康项目-01.md', reuploadExisting: true, dryRun: true,
    rewriteMarkdown: true, help: false,
  });
  assert.equal(parseCliArgs(['../docs/某知识库']).targetPath, '../docs/某知识库');
  assert.equal(parseCliArgs(['a.csv']).targetPath, 'a.csv');
  assert.equal(parseCliArgs(['--reupload-existing']).reuploadExisting, true);
  assert.equal(parseCliArgs(['-h']).help, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs([]).targetPath, null);
  assert.equal(parseCliArgs([]).rewriteMarkdown, false);
  assert.throws(() => parseCliArgs(['a.md', 'b.md']), /一个文件或目录/);
  assert.throws(() => parseCliArgs(['--unknown']), /未知参数/);
});

test('withRetry respects Retry-After and backs off on Feishu and transport errors', async () => {
  const delays = [];
  let calls = 0;
  const result = await withRetry(async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('limited'), {
      response: { status: 429, headers: { 'retry-after': '3' } },
    });
    if (calls === 2) return { code: 99991400, msg: 'limited' };
    if (calls === 3) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    if (calls === 4) throw Object.assign(new Error('down'), { response: { status: 503 } });
    return { code: 0, data: 'ok' };
  }, { baseDelayMs: 100, wait: (ms) => delays.push(ms) });
  assert.equal(result.data, 'ok');
  assert.deepEqual(delays, [3000, 200, 400, 800]);
  assert.equal(retryAfterMs({ 'Retry-After': 'Thu, 01 Jan 1970 00:00:07 GMT' }, 1000), 6000);
});

test('withRetry stops immediately on permanent errors and limits temporary retries to four', async () => {
  let calls = 0;
  await assert.rejects(() => withRetry(async () => {
    calls++;
    return { code: 131006, msg: 'permission denied' };
  }), /permission denied/);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(() => withRetry(async () => {
    calls++;
    throw Object.assign(new Error('busy'), { response: { status: 400, data: { code: 1771002 } } });
  }, { wait: () => {} }), /busy/);
  assert.equal(calls, 5);
});

test('expired and nearly expired user tokens rotate and persist before use and on API rejection', async (t) => {
  const tokenFile = path.join(tempDir(t), 'user_token.json');
  const api = new FeishuApi('app', 'secret', tokenFile);
  api.saveUserToken({ access_token: 'old', refresh_token: 'r0', expires_in: -1, refresh_expires_in: 3600 });
  api.getTenantAccessToken = async () => 'tenant';
  let refreshes = 0;
  t.mock.method(axios, 'post', async (url, body, options) => {
    assert.equal(url, 'https://open.feishu.cn/open-apis/authen/v1/oidc/refresh_access_token');
    assert.deepEqual(body, { grant_type: 'refresh_token', refresh_token: 'r' + refreshes });
    assert.equal(options.headers.Authorization, 'Bearer tenant');
    refreshes++;
    return { data: { code: 0, data: {
      access_token: 'a' + refreshes, refresh_token: 'r' + refreshes,
      expires_in: 3600, refresh_expires_in: 7200,
    } } };
  });

  assert.equal(await api.loadUserToken(), true);
  assert.equal(api.userToken, 'a1');
  api.tokenData.expires_at = Date.now() + 60000;
  const headers = [];
  api.client.httpInstance.defaults.adapter = async (config) => {
    headers.push(config.headers.Authorization);
    const data = headers.length === 2 ? { code: 99991663 } : { code: 0, data: { items: ['ok'] } };
    return { data, status: 200, headers: {}, config };
  };
  await api.getDocBlocks('doc');
  assert.deepEqual(await api.getDocBlocks('doc'), ['ok']);
  assert.deepEqual(headers, ['Bearer a2', 'Bearer a2', 'Bearer a3']);
  assert.equal(refreshes, 3);
  const stored = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  assert.equal(stored.access_token, 'a3');
  assert.equal(stored.refresh_token, 'r3');
  assert.ok(stored.expires_at > Date.now());
  assert.equal(stored.refresh_expires_at - stored.expires_at, 3600000);
});

test('a repeated expired-token error only refreshes once and asks for authorization', async (t) => {
  const api = new FeishuApi('app', 'secret', path.join(tempDir(t), 'user_token.json'));
  api.saveUserToken({ access_token: 'a', refresh_token: 'r' });
  let refreshes = 0;
  api.requestUserToken = async () => {
    refreshes++;
    return { access_token: 'next', refresh_token: 'rotated' };
  };
  api.client.docx.documentBlock.list = async () => {
    throw Object.assign(new Error('expired'), { response: { data: { code: 99991677 } } });
  };
  await assert.rejects(() => api.getDocBlocks('doc'), /重新授权/);
  assert.equal(refreshes, 1);
});

test('csvToMarkdownTable handles escaped quotes, commas, pipes, line breaks and missing columns', () => {
  const csv = 'name,comment\r\n"one, two","say ""yes""|ok",extra\r\nthree,"next\r\nline"\r\nfour\r\n';
  assert.equal(csvToMarkdownTable(csv), [
    '| name | comment |  |',
    '| --- | --- | --- |',
    '| one, two | say "yes"\\|ok | extra |',
    '| three | next line |  |',
    '| four |  |  |',
  ].join('\n'));
  assert.equal(csvToMarkdownTable('\r\n'), '');
});

test('directory traversal sorts folders and files naturally', async (t) => {
  const dir = tempDir(t);
  for (const name of ['part10', 'part2']) {
    fs.mkdirSync(path.join(dir, name));
    for (const file of ['10.md', '2.md', '3.csv']) fs.writeFileSync(path.join(dir, name, file), '');
  }
  const tree = await getDirectoryStructure(dir);
  assert.deepEqual(tree.map((item) => item.name), ['part2', 'part10']);
  assert.deepEqual(tree[0].children.map((item) => item.name), ['2.md', '3.csv', '10.md']);
  assert.deepEqual(getMarkdownFiles(dir), tree.flatMap((item) => item.children.map((child) => child.fullPath)));
});

test('dry-run scans only the target, counts references and never rewrites or downloads', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '文档.md');
  const text = '![](https://example.invalid/1.png)\n![](local.png)\n`![](ignore.png)`';
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(dir, 'other.csv'), 'a,b');
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'upload.js'), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 5000, env: { FEISHU_MARKDOWN_DIR: dir },
  });
  const single = run('文档.md', '--dry-run', '--rewrite-markdown');
  assert.equal(single.status, 0, single.stdout);
  assert.match(single.stdout, /1 个文档，远程图片 1 张，本地图片 1 张/);
  assert.doesNotMatch(single.stdout, /other.csv/);
  const all = run('--dry-run');
  assert.equal(all.status, 0);
  assert.match(all.stdout, /2 个文档/);
  assert.match(all.stdout, /other.csv/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.existsSync(path.join(dir, '_images')), false);
});

test('one failed image logs a warning and does not prevent subsequent bindings', async (t) => {
  const ids = ['a', 'b', 'c'];
  const { api } = createMockApi({
    convertResponse: {
      first_level_block_ids: ids,
      blocks: ids.map((id) => ({ block_id: id, block_type: 27, image: {} })),
    },
    onDescendantCreate: () => ({
      data: {
        block_id_relations: ids.map((id) => ({ temporary_block_id: id, block_id: 'real_' + id })),
      },
    }),
  });
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  const bound = [];
  api.uploadAndBindImage = async (documentId, realBlockId) => {
    if (realBlockId === 'real_b') throw new Error('超过 20MB');
    bound.push(realBlockId);
  };
  const result = await api.writeMarkdownContent('doc', ids.map((id) => '![](' + id + '.png)').join('\n'));
  assert.deepEqual(bound, ['real_a', 'real_c']);
  assert.deepEqual(result.imageFailures.map((item) => item.url), ['b.png']);
  assert.ok(logs.some((line) => line.includes('[WARN]') && line.includes('b.png') && line.includes('20MB')));
  assert.ok(logs.some((line) => line.includes('上传图片 [3/3]')));
});

test('skipped documents are untouched, images reuse memory and disk, source rewrite is opt-in', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '1.md');
  const original = '![](https://example.invalid/pic)\n![](https://example.invalid/pic)';
  fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(dir, '2.md'), '![](https://example.invalid/skip.png)');
  const downloads = [];
  t.mock.method(axios, 'get', async (url) => {
    downloads.push(url);
    return { data: Buffer.from('image'), headers: { 'content-type': 'image/jpeg' } };
  });
  const contents = [];
  const api = {
    getOrCreateDoc: async (title) => ({ reused: title === '2', documentToken: title }),
    getDocBlocks: async () => ['root', 'text'],
    writeMarkdownContent: async (id, content) => contents.push(content),
  };
  const target = await scanTarget(dir, false);
  const first = await uploadDocuments(api, target, {});
  assert.equal(first.filesSkipped, 1);
  assert.equal(first.filesUploaded, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.match(contents[0], /_images\/pic-[a-f0-9]{12}\.jpg/);
  await uploadDocuments(api, target, { rewriteMarkdown: true });
  assert.equal(fs.readFileSync(file, 'utf8'), contents[0]);
  assert.equal(contents[1], contents[0]);
  assert.deepEqual(downloads, ['https://example.invalid/pic']);
  assert.equal(fs.readFileSync(path.join(dir, '2.md'), 'utf8'), '![](https://example.invalid/skip.png)');
});

test('failed downloads are reported once, keep original links and do not delete old content', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'partial.md');
  const badUrl = 'https://example.invalid/missing.png';
  fs.writeFileSync(file, '![](' + badUrl + ')\n![](good.png)');
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  const download = t.mock.method(axios, 'get', async () => { throw new Error('HTTP 404'); });
  const { api, uploadedBindings } = createMockApi({
    convertResponse: {
      first_level_block_ids: ['bad', 'good'],
      blocks: ['bad', 'good'].map((id) => ({ block_id: id, block_type: 27, image: {} })),
    },
    onDescendantCreate: () => ({
      data: {
        block_id_relations: ['bad', 'good'].map((id) => ({ temporary_block_id: id, block_id: 'r_' + id })),
      },
    }),
  });
  api.getOrCreateDoc = async () => ({ reused: true, documentToken: 'doc' });
  api.getDocBlocks = async () => ['root', 'old'];
  api.getBlockChildren = async () => ['old'];
  api.deleteRootChildrenPrefix = async () => assert.fail('must preserve old content');
  const stats = await uploadDocuments(api, await scanTarget(file, false), {
    reuploadExisting: true, rewriteMarkdown: true,
  });
  assert.equal(stats.failed, 0);
  assert.equal(stats.filesUploaded, 0);
  assert.equal(stats.incomplete[0].file, 'partial.md');
  assert.equal(stats.incomplete[0].imageFailures[0].url, badUrl);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(uploadedBindings.map((binding) => binding.image.url), ['good.png']);
  assert.ok(fs.readFileSync(file, 'utf8').includes(badUrl));
  assert.match(logs.join('\n'), /未完整上传.*--reupload-existing.*\n.*partial.md\n.*missing.png.*404/);
});

test('export help bypasses preflight and missing configuration exits before fetching', (t) => {
  const dir = tempDir(t);
  const run = (host, ...args) => spawnSync(process.execPath, [path.join(__dirname, '../export.js'), ...args], {
    encoding: 'utf8', timeout: 5000,
    env: { YUQUE_HOST: host, YUQUE_COOKIE_FILE: path.join(dir, 'missing.json') },
  });
  for (const flag of ['-h', '--help']) {
    const help = run('', flag);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /用法/);
  }
  for (const host of ['', 'https://xxx.yuque.com/']) {
    const res = run(host);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /YUQUE_HOST/);
  }
  const res = run('https://team.yuque.com');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /cookies.json/);
  assert.equal(res.stdout, '');
});

test('rewriting only changes image URLs and preserves titles and line endings', async () => {
  const url = 'https://example.invalid/image.png';
  const original = '![alt](<' + url + '> "title")\r\n![alt2](' + url + ' "another title")\r\n';
  const dir = path.resolve('docs');
  const cache = new Map([[url, path.join(dir, '_images', 'my image.png')]]);
  const stats = { imagesFound: 0, localImages: 0, remoteImages: 0, imagesCached: 0 };
  const rewritten = await rewriteMarkdownImageLinks(original, path.join(dir, 'doc.md'), dir, cache, stats);
  assert.equal(rewritten, original.replaceAll(url, '_images/my%20image.png'));
});

test('SDK media upload detects an expired token before unwrapping data and binds with new credentials', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'test.png'), 'image');
  const api = new FeishuApi('app', 'secret', path.join(dir, 'user_token.json'));
  api.saveUserToken({ access_token: 'old', refresh_token: 'r' });
  api.requestUserToken = async () => ({ access_token: 'new', refresh_token: 'r2' });
  const calls = [];
  api.client.httpInstance.defaults.adapter = async (config) => {
    calls.push([config.url.split('/').pop(), config.headers.Authorization]);
    if (calls.length === 3) {
      const body = JSON.parse(config.data);
      assert.deepEqual(body.requests[0], { block_id: 'img', replace_image: { token: 'file_1' } });
    }
    const data = calls.length === 1
      ? { code: 99991668, msg: 'expired' }
      : { code: 0, data: { file_token: 'file_1' } };
    return { data, status: 200, headers: {}, config };
  };
  await api.uploadAndBindImage('doc', 'img', { url: 'test.png', baseDir: dir });
  assert.deepEqual(calls, [
    ['upload_all', 'Bearer old'],
    ['upload_all', 'Bearer new'],
    ['batch_update', 'Bearer new'],
  ]);
});

test('invalid refresh responses do not replace stored tokens, expired refresh tokens make no request', async (t) => {
  const file = path.join(tempDir(t), 'user_token.json');
  const api = new FeishuApi('app', 'secret', file);
  api.getTenantAccessToken = async () => 'tenant';
  const post = t.mock.method(axios, 'post', async () => ({ data: { code: 0, data: {} } }));
  api.saveUserToken({ access_token: 'old', refresh_token: 'r', expires_in: 0 });
  assert.equal(await api.loadUserToken(), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).access_token, 'old');
  api.saveUserToken({ access_token: 'old', refresh_token: 'r', expires_in: 0, refresh_expires_in: 0 });
  assert.equal(await api.loadUserToken(), false);
  assert.equal(post.mock.callCount(), 1);
});

test('replaying a delete reuses its client token but the next batch has a different token', async (t) => {
  const api = new FeishuApi('app', 'secret', path.join(tempDir(t), 'user_token.json'));
  api.saveUserToken({ access_token: 'a', refresh_token: 'r' });
  api.requestUserToken = async () => ({ access_token: 'next', refresh_token: 'rotated' });
  const calls = [];
  api.client.docx.documentBlockChildren.batchDelete = async ({ params, data }) => {
    calls.push({ clientToken: params.client_token, count: data.end_index });
    return { code: calls.length === 1 ? 99991664 : 0 };
  };
  await api.deleteRootChildrenPrefix('doc', 'root', 103);
  assert.deepEqual(calls.map((call) => call.count), [100, 100, 3]);
  assert.ok(calls[0].clientToken);
  assert.equal(calls[0].clientToken, calls[1].clientToken);
  assert.notEqual(calls[1].clientToken, calls[2].clientToken);
});
