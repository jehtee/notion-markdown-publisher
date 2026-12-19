import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {convertMarkdown, findPublishFiles, publishFolder, resolveRepoPath} from '../src/publisher.js';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

async function repo(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notion-publisher-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), {recursive: true});
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

// In-memory Notion: every block (pages included) has an id and a list of children.
function notionMock(initial = {}) {
  let next = 0;
  const children = new Map(Object.entries(initial));
  const blocks = new Map();
  const trashed = new Set();
  const uploads = [];
  const calls = {create: 0, append: 0};
  for (const list of children.values()) for (const block of list) blocks.set(block.id, block);
  const kids = (id) => {
    if (!children.has(id)) children.set(id, []);
    return children.get(id);
  };
  const store = (parentId, block) => {
    const id = block.id || `b${++next}`;
    const payload = block[block.type] || {};
    const {children: nested, ...rest} = payload;
    const stored = {id, type: block.type, has_children: Boolean(nested?.length), [block.type]: rest};
    blocks.set(id, stored);
    kids(parentId).push(stored);
    for (const child of nested || []) store(id, child);
    return stored;
  };
  return {
    children, blocks, trashed, uploads, calls,
    kids,
    titles: (id) => kids(id).filter((block) => block.type === 'child_page' && !trashed.has(block.id)).map((block) => block.child_page.title),
    client: {
      pages: {
        create: async ({parent, properties}) => {
          calls.create += 1;
          const title = properties.title.title[0].text.content;
          return store(parent.page_id, {type: 'child_page', child_page: {title}});
        },
        update: async ({page_id, in_trash}) => {
          if (in_trash) {
            trashed.add(page_id);
            for (const list of children.values()) {
              const index = list.findIndex((block) => block.id === page_id);
              if (index >= 0) list.splice(index, 1);
            }
          }
          return {id: page_id};
        },
      },
      fileUploads: {
        create: async ({filename, content_type}) => {
          const upload = {id: `upload-${uploads.length + 1}`, filename, content_type};
          uploads.push(upload);
          return upload;
        },
        send: async ({file_upload_id, file}) => {
          const upload = uploads.find((item) => item.id === file_upload_id);
          upload.bytes = file.data.size;
          return {id: file_upload_id, status: 'uploaded'};
        },
      },
      blocks: {
        children: {
          list: async ({block_id}) => ({results: [...kids(block_id)], has_more: false, next_cursor: null}),
          append: async ({block_id, children: added}) => {
            calls.append += 1;
            return {results: added.map((block) => store(block_id, block))};
          },
        },
        delete: async ({block_id}) => {
          for (const list of children.values()) {
            const index = list.findIndex((block) => block.id === block_id);
            if (index >= 0) list.splice(index, 1);
          }
          return {id: block_id};
        },
      },
    },
  };
}

const run = (notion, workspace, extra = {}) =>
  publishFolder({notion: notion.client, workspace, projectPageId: 'project', ...extra});

test('resolveRepoPath rejects traversal', () => {
  assert.throws(() => resolveRepoPath('/repo', '../outside.md', 'source'), /escapes/);
});

test('.md and .pdf files in the publish folder and its subfolders are published, titled by filename', async () => {
  const dir = await repo({
    'publish/vision-trg.md': '# Vision',
    'publish/proposal-01.pdf': '%PDF',
    'publish/road-map.png': PNG,
    'publish/images/road-map.png': PNG,
    'publish/clients/ispa/plan.md': '# Plan',
    'publish/.hidden/secret.md': '# Not published',
    'notes.md': '# Not published',
  });
  const files = await findPublishFiles(dir, 'publish');
  assert.deepEqual(files.map((file) => [file.title, file.kind, file.folders.join('/'), file.source]), [
    ['proposal-01', 'pdf', '', 'publish/proposal-01.pdf'],
    ['vision-trg', 'markdown', '', 'publish/vision-trg.md'],
    ['plan', 'markdown', 'clients/ispa', 'publish/clients/ispa/plan.md'],
  ]);
});

test('folders become pages inside their parent folder page, reusing pages that already exist', async () => {
  const dir = await repo({
    'publish/top.md': '# Top',
    'publish/clients/ispa/plan.md': '# Plan\n\n![Map](../../images/map.png)',
    'publish/clients/ispa/brief.pdf': '%PDF',
    'publish/clients/trg/roadmap.md': '# Roadmap',
    'publish/images/map.png': PNG,
  });
  const notion = notionMock({
    project: [{id: 'clients-page', type: 'child_page', has_children: true, child_page: {title: 'clients'}}],
  });
  await run(notion, dir);
  await run(notion, dir);

  assert.deepEqual(notion.titles('project'), ['clients', 'top']);
  assert.deepEqual(notion.titles('clients-page'), ['ispa', 'trg']);
  const ispa = notion.kids('clients-page').find((block) => block.child_page?.title === 'ispa').id;
  assert.deepEqual(notion.titles(ispa), ['plan']);
  assert.deepEqual(notion.kids(ispa).filter((block) => block.type === 'file').map((block) => block.file.name), ['brief.pdf']);
  const plan = notion.kids(ispa).find((block) => block.child_page?.title === 'plan').id;
  assert.equal(notion.kids(plan).filter((block) => block.type === 'image').length, 1);
});

test('a Markdown file named like a folder becomes that folder page\'s content, keeping its sub-pages and PDFs', async () => {
  const dir = await repo({
    'publish/clients.md': '# Clients overview',
    'publish/clients/brief.pdf': '%PDF',
    'publish/clients/ispa.md': '# ISPA',
  });
  const notion = notionMock();
  await run(notion, dir);
  await run(notion, dir);

  assert.deepEqual(notion.titles('project'), ['clients']);
  const clients = notion.kids('project')[0].id;
  assert.deepEqual(notion.kids(clients).map((block) => block.type).sort(), ['child_page', 'file', 'heading_1']);
});

test('a repository without a publish folder leaves Notion alone', async () => {
  const dir = await repo({'notes.md': '# Not published'});
  const notion = notionMock({
    project: [{id: 'old', type: 'child_page', has_children: false, child_page: {title: 'old'}}],
  });
  const calls = [];
  const client = new Proxy(notion.client, {get: (target, key) => (calls.push(key), target[key])});
  assert.equal(await findPublishFiles(dir, 'publish'), null);
  assert.equal(await publishFolder({notion: client, workspace: dir, parentPageId: 'home', projectPageTitle: 'ISPA - 00 - Roadmap'}), null);
  assert.deepEqual(calls, []);
});

test('relative links become plain text', () => {
  const blocks = convertMarkdown('See [other](./other.md) and [site](https://example.com).', 'a.md');
  const runs = blocks[0].paragraph.rich_text;
  assert.equal(runs.find((item) => item.text.content === 'other').text.link, undefined);
  assert.equal(runs.find((item) => item.text.content === 'site').text.link.url, 'https://example.com');
});

test('lists nested three levels deep are accepted, four are rejected', () => {
  assert.doesNotThrow(() => convertMarkdown('- a\n  - b\n    - c', 'ok.md'));
  assert.throws(() => convertMarkdown('- a\n  - b\n    - c\n      - d', 'deep.md'), /more than two levels deep/);
});

test('publishes a page with its local image uploaded to Notion', async () => {
  const dir = await repo({
    'publish/vision-trg.md': '# TRG Roadmap\n\n![TRG and ISPA roadmap](road-map-01.png)\n\n![Shot](../shots/login%20page.png)\n\n![Remote](https://example.com/a.png)',
    'publish/road-map-01.png': PNG,
    'shots/login page.png': PNG,
  });
  const notion = notionMock();
  await run(notion, dir);

  assert.deepEqual(notion.titles('project'), ['vision-trg']);
  const pageId = notion.kids('project')[0].id;
  const images = notion.kids(pageId).filter((block) => block.type === 'image');
  assert.equal(images.length, 3);
  assert.deepEqual(images[0].image.file_upload, {id: 'upload-1'});
  assert.equal(images[0].image.caption[0].text.content, 'TRG and ISPA roadmap');
  assert.deepEqual(images[1].image.file_upload, {id: 'upload-2'});
  assert.equal(images[2].image.external.url, 'https://example.com/a.png');
  assert.deepEqual(notion.uploads.map((upload) => [upload.filename, upload.content_type]), [
    ['road-map-01.png', 'image/png'],
    ['login page.png', 'image/png'],
  ]);
  assert.equal(notion.kids(pageId).at(-1).type, 'image');
  assert.equal(notion.kids(pageId).some((block) => block.type === 'divider'), false);
});

test('a missing image stops the run before anything in Notion changes', async () => {
  const dir = await repo({'publish/a.md': '# A', 'publish/b.md': '![x](missing.png)'});
  const notion = notionMock();
  await assert.rejects(() => run(notion, dir), /missing\.png not found/);
  assert.equal(notion.calls.create, 0);
  assert.equal(notion.calls.append, 0);
});

test('every run rewrites the page by title, replacing old content without duplicating it', async () => {
  const dir = await repo({'publish/a.md': '# A\n\n![i](i.png)', 'publish/i.png': PNG});
  const old = {rich_text: [{plain_text: 'Published from GitHub: publish/a.md · 123'}]};
  const notion = notionMock({
    project: [{id: 'pa', type: 'child_page', has_children: true, child_page: {title: 'a'}}],
    pa: [{id: 'old1', type: 'divider', divider: {}}, {id: 'old2', type: 'paragraph', paragraph: old}],
  });
  await run(notion, dir);
  await run(notion, dir);
  assert.deepEqual(notion.titles('project'), ['a']);
  assert.equal(notion.uploads.length, 2);
  assert.deepEqual(notion.kids('pa').map((block) => block.type), ['heading_1', 'image']);
});

test('PDFs become file links on the project page and are replaced, not duplicated', async () => {
  const dir = await repo({'publish/proposal-01.pdf': '%PDF-1'});
  const notion = notionMock({project: [
    {id: 'own', type: 'paragraph', paragraph: {rich_text: [{plain_text: 'My notes'}]}},
    {id: 'oldpdf', type: 'file', file: {name: 'proposal-01.pdf', caption: [{plain_text: 'Published from GitHub: publish/proposal-01.pdf · 123'}]}},
    {id: 'otherpdf', type: 'file', file: {name: 'mine.pdf', caption: []}},
  ]});
  await run(notion, dir);
  await fs.writeFile(path.join(dir, 'publish/proposal-01.pdf'), '%PDF-2');
  await run(notion, dir);

  const files = notion.kids('project').filter((block) => block.type === 'file');
  assert.deepEqual(files.map((block) => block.file.name), ['mine.pdf', 'proposal-01.pdf']);
  assert.equal(files[1].file.caption, undefined);
  assert.equal(notion.uploads.at(-1).content_type, 'application/pdf');
  assert.equal(notion.kids('project')[0].id, 'own');
});

test('files removed from the publish folder stay in Notion; other pages are left alone', async () => {
  const dir = await repo({'publish/a.md': '# A', 'publish/b.md': '# B'});
  const notion = notionMock({project: [{id: 'mine', type: 'child_page', has_children: false, child_page: {title: 'My own page'}}]});
  await run(notion, dir);
  assert.deepEqual(notion.titles('project'), ['My own page', 'a', 'b']);

  await fs.rm(path.join(dir, 'publish/b.md'));
  await run(notion, dir);
  assert.deepEqual(notion.titles('project'), ['My own page', 'a', 'b']);
  assert.equal(notion.trashed.size, 0);
});

test('finds the project page inside a column layout instead of creating a duplicate', async () => {
  const dir = await repo({'publish/a.md': '# A'});
  const notion = notionMock({
    home: [{id: 'columns', type: 'column_list', has_children: true, column_list: {}}],
    columns: [{id: 'col', type: 'column', has_children: true, column: {}}],
    col: [{id: 'existing', type: 'child_page', has_children: false, child_page: {title: 'TRG - 00 - Roadmap'}}],
  });
  const result = await publishFolder({notion: notion.client, workspace: dir, parentPageId: 'home', projectPageTitle: 'TRG - 00 - Roadmap'});
  assert.equal(result.projectPageId, 'existing');
  assert.deepEqual(notion.titles('existing'), ['a']);
});

test('refuses to guess when two pages share a title', async () => {
  const dir = await repo({'publish/a.md': '# A'});
  const notion = notionMock({
    project: [
      {id: 'p1', type: 'child_page', has_children: false, child_page: {title: 'a'}},
      {id: 'p2', type: 'child_page', has_children: false, child_page: {title: 'a'}},
    ],
  });
  await assert.rejects(() => run(notion, dir), /Multiple pages named "a"/);
});
