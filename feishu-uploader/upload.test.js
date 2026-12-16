const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
