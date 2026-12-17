import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {convertMarkdown, publishManifest, readManifest, resolveRepoPath} from '../src/publisher.js';

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'notion-publisher-'));
}

function createNotionMock() {
  let nextId = 0;
  const pages = new Map();

  const newId = (prefix) => {
    nextId += 1;
    return `${prefix}-${nextId}`;
  };

  const ensurePage = (pageId) => {
    if (!pages.has(pageId)) {
      pages.set(pageId, {title: '', children: []});
    }

    return pages.get(pageId);
  };

  ensurePage('root-page');

  return {
    pages,
    client: {
      pages: {
        create: async ({parent, properties}) => {
          const pageId = newId('page');
          const title = properties.title.title[0].text.content;
          ensurePage(pageId).title = title;
          ensurePage(parent.page_id).children.push({
            id: newId('block'),
            type: 'child_page',
            child_page: {title},
          });
          return {id: pageId};
        },
        update: async ({page_id, properties}) => {
          ensurePage(page_id).title = properties.title.title[0].text.content;
          return {id: page_id};
        },
      },
      blocks: {
        children: {
          list: async ({block_id}) => ({
            results: ensurePage(block_id).children,
            has_more: false,
            next_cursor: null,
          }),
          append: async ({block_id, children}) => {
            const created = children.map((child) => ({...child, id: newId('append')}));
            ensurePage(block_id).children.push(...created);
            return {results: created};
          },
        },
        delete: async ({block_id}) => {
          for (const page of pages.values()) {
            const index = page.children.findIndex((child) => child.id === block_id);
            if (index >= 0) {
              page.children.splice(index, 1);
              return {id: block_id};
            }
          }
          return {id: block_id};
        },
      },
    },
  };
}

test('resolveRepoPath rejects traversal', () => {
  assert.throws(() => resolveRepoPath('/repo', '../outside.md', 'source'), /escapes/);
});

test('readManifest validates required fields', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'pages.json'), JSON.stringify({rootPageId: '', pages: []}), 'utf8');
  await assert.rejects(() => readManifest(path.join(dir, 'pages.json')), /rootPageId/);
});

test('publishManifest creates missing page and stores pageId', async () => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'docs'), {recursive: true});
  await fs.writeFile(path.join(dir, 'docs', 'overview.md'), '# Overview\n\nHello **world**.', 'utf8');

  const manifest = {
    rootPageId: 'root-page',
    pages: [{source: 'docs/overview.md', notionPath: 'Client/Overview'}],
  };

  const notion = createNotionMock();
  const result = await publishManifest({manifest, workspace: dir, notion: notion.client});

  assert.equal(result.manifestChanged, true);
  assert.equal(typeof manifest.pages[0].pageId, 'string');
});

test('relative links are sanitized and page still publishes', async () => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'docs'), {recursive: true});
  await fs.writeFile(path.join(dir, 'docs', 'links.md'), '[local](./other.md)', 'utf8');

  const manifest = {
    rootPageId: 'root-page',
    pages: [{source: 'docs/links.md', notionPath: 'Client/Links'}],
  };

  const notion = createNotionMock();
  await publishManifest({manifest, workspace: dir, notion: notion.client});

  const page = notion.pages.get(manifest.pages[0].pageId);
  const paragraph = page.children.find((block) => block.type === 'paragraph');
  assert.ok(paragraph);
  const richText = paragraph.paragraph.rich_text;
  assert.equal(richText.some((item) => item?.text?.content === 'local'), true);
  assert.equal(richText.some((item) => item?.text?.link?.url), false);
});

test('lists nested three levels deep are accepted, four are rejected', () => {
  assert.doesNotThrow(() => convertMarkdown('- a\n  - b\n    - c', 'docs/ok.md'));
  assert.throws(
    () => convertMarkdown('- a\n  - b\n    - c\n      - d', 'docs/deep.md'),
    /more than two levels deep/,
  );
});

function layoutMock(rootChildren) {
  const children = new Map(Object.entries(rootChildren));
  const created = [];
  return {
    created,
    client: {
      pages: {
        create: async ({parent, properties}) => {
          const id = `new-${created.length + 1}`;
          created.push({id, parent: parent.page_id, title: properties.title.title[0].text.content});
          return {id};
        },
        update: async ({page_id}) => ({id: page_id}),
      },
      blocks: {
        children: {
          list: async ({block_id}) => ({results: children.get(block_id) || [], has_more: false, next_cursor: null}),
          append: async ({children: blocks}) => ({results: blocks.map((_, index) => ({id: `appended-${index}`}))}),
        },
        delete: async ({block_id}) => ({id: block_id}),
      },
    },
  };
}

test('finds an existing page placed inside a column layout instead of creating a duplicate', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'migration.md'), '# Migration', 'utf8');
  const notion = layoutMock({
    'root-page': [
      {id: 'heading', type: 'heading_1', has_children: false},
      {id: 'columns', type: 'column_list', has_children: true},
    ],
    columns: [
      {id: 'col-left', type: 'column', has_children: true},
      {id: 'col-right', type: 'column', has_children: true},
    ],
    'col-left': [],
    'col-right': [{id: 'existing-page', type: 'child_page', has_children: true, child_page: {title: 'ISPA - Migration'}}],
    'existing-page': [{id: 'nested-page', type: 'child_page', has_children: false, child_page: {title: 'ISPA - Migration'}}],
  });
  const manifest = {rootPageId: 'root-page', pages: [{source: 'migration.md', notionPath: 'ISPA - Migration'}]};

  await publishManifest({manifest, workspace: dir, notion: notion.client});

  assert.deepEqual(notion.created, []);
  assert.equal(manifest.pages[0].pageId, 'existing-page');
});

test('refuses to guess when two pages share a title', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'migration.md'), '# Migration', 'utf8');
  const notion = layoutMock({
    'root-page': [
      {id: 'columns', type: 'column_list', has_children: true},
      {id: 'dupe', type: 'child_page', has_children: false, child_page: {title: 'ISPA - Migration'}},
    ],
    columns: [{id: 'col', type: 'column', has_children: true}],
    col: [{id: 'original', type: 'child_page', has_children: false, child_page: {title: 'ISPA - Migration'}}],
  });
  const manifest = {rootPageId: 'root-page', pages: [{source: 'migration.md', notionPath: 'ISPA - Migration'}]};

  await assert.rejects(() => publishManifest({manifest, workspace: dir, notion: notion.client}), /Multiple pages named/);
  assert.deepEqual(notion.created, []);
});
