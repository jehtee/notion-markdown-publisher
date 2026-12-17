import fs from 'node:fs/promises';
import path from 'node:path';
import martian from '@tryfabric/martian';
import {isNotionClientError} from '@notionhq/client';

const {markdownToBlocks} = martian;
const PAGE_SIZE = 100;
const APPEND_BATCH_SIZE = 100;
const MAX_RETRIES = 5;
const MIN_REQUEST_INTERVAL_MS = 350;
const MAX_BLOCKS = 1000;
const MAX_RICH_TEXT_LENGTH = 2000;
const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const PRESERVED_TYPES = new Set(['child_page', 'child_database']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
}

export function resolveRepoPath(workspace, relativePath, label) {
  ensureString(relativePath, label);
  if (path.isAbsolute(relativePath)) throw new Error(`${label} must be repository-relative: ${relativePath}`);
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative !== '..' && !relative.startsWith(`..${path.sep}`)) return resolved;
  throw new Error(`${label} escapes the repository: ${relativePath}`);
}

function parseNotionPath(value, index) {
  const parts = Array.isArray(value)
    ? value.map((part) => String(part).trim())
    : typeof value === 'string'
      ? value.split('/').map((part) => part.trim())
      : [];
  if (!parts.length || parts.some((part) => !part)) {
    throw new Error(`pages[${index}].notionPath must be a non-empty slash-delimited string or array.`);
  }
  return parts;
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Manifest must be a JSON object.');
  ensureString(manifest.rootPageId, 'rootPageId');
  if (!Array.isArray(manifest.pages) || manifest.pages.length === 0) throw new Error('Manifest pages must be a non-empty array.');
  const sources = new Set();
  manifest.pages.forEach((entry, index) => {
    ensureString(entry?.source, `pages[${index}].source`);
    parseNotionPath(entry.notionPath, index);
    if (entry.title !== undefined) ensureString(entry.title, `pages[${index}].title`);
    if (entry.pageId !== undefined) ensureString(entry.pageId, `pages[${index}].pageId`);
    if (sources.has(entry.source)) throw new Error(`Duplicate source in manifest: ${entry.source}`);
    sources.add(entry.source);
  });
  return manifest;
}

export async function readManifest(manifestPath) {
  try {
    return validateManifest(JSON.parse(await fs.readFile(manifestPath, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read manifest ${manifestPath}: ${error.message}`);
  }
}

function sanitizeRichText(richText, sourcePath) {
  if (!Array.isArray(richText)) return;
  for (const item of richText) {
    const content = item?.text?.content;
    if (typeof content === 'string' && content.length > MAX_RICH_TEXT_LENGTH) {
      throw new Error(`${sourcePath} contains text over Notion's ${MAX_RICH_TEXT_LENGTH}-character limit.`);
    }
    const link = item?.text?.link?.url;
    if (link && !SAFE_URL.test(link)) {
      console.log(`::warning file=${sourcePath}::Removed unsupported link target ${link}`);
      delete item.text.link;
    }
  }
}

function validateAndSanitizeBlocks(blocks, sourcePath) {
  if (!Array.isArray(blocks) || blocks.length > MAX_BLOCKS) {
    throw new Error(`${sourcePath} exceeds Notion's ${MAX_BLOCKS} block limit.`);
  }
  let count = 0;
  // Notion accepts at most two levels of nested children in one append request.
  const walk = (block, location, nesting = 0) => {
    if (nesting > 2) {
      throw new Error(`${sourcePath} nests content more than two levels deep at ${location}; Notion rejects that in one request.`);
    }
    count += 1;
    if (count > MAX_BLOCKS) throw new Error(`${sourcePath} exceeds Notion's ${MAX_BLOCKS} block limit.`);
    const type = block?.type;
    const payload = type ? block[type] : undefined;
    if (!type || !payload) throw new Error(`${sourcePath} has an invalid block at ${location}.`);
    sanitizeRichText(payload.rich_text, sourcePath);
    if (Array.isArray(payload.children)) {
      payload.children.forEach((child, index) => walk(child, `${location}.children[${index}]`, nesting + 1));
    }
  };
  blocks.forEach((block, index) => walk(block, `blocks[${index}]`));
  return blocks;
}

export function convertMarkdown(markdown, sourcePath) {
  const parserErrors = [];
  const blocks = markdownToBlocks(markdown, {notionLimits: {truncate: false, onError: (error) => parserErrors.push(error)}});
  if (parserErrors.length) throw new Error(`${sourcePath} exceeds a Notion content limit: ${parserErrors.map((error) => error.message).join('; ')}`);
  return validateAndSanitizeBlocks(blocks, sourcePath);
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

class NotionGateway {
  constructor(notion) {
    this.notion = notion;
    this.lastRequestAt = 0;
  }
  isRetryable(error) {
    if (!isNotionClientError(error)) return false;
    const status = error.status;
    if (typeof status === 'number' && (status === 429 || status >= 500)) return true;
    return ['rate_limited', 'service_unavailable', 'request_timeout', 'response_error'].includes(String(error.code || ''));
  }
  async call(label, fn) {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const waitMs = Math.max(0, MIN_REQUEST_INTERVAL_MS - (Date.now() - this.lastRequestAt));
      if (waitMs) await sleep(waitMs);
      this.lastRequestAt = Date.now();
      try {
        return await fn();
      } catch (error) {
        if (!this.isRetryable(error) || attempt === MAX_RETRIES - 1) throw new Error(`${label} failed: ${error.message}`);
        await sleep((2 ** attempt) * 500);
      }
    }
    throw new Error(`${label} failed after retries.`);
  }
}

async function listChildren(gateway, blockId) {
  const results = [];
  let cursor;
  do {
    const response = await gateway.call(`List children for ${blockId}`, () => gateway.notion.blocks.children.list({block_id: blockId, page_size: PAGE_SIZE, start_cursor: cursor}));
    results.push(...response.results);
    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);
  return results;
}

// Notion shows a page inside a column, toggle or callout as part of the parent page,
// but the API lists it as a child of that layout block, not of the page itself.
// Look through layout blocks (never into other pages) so those pages are found.
const MAX_LAYOUT_DEPTH = 4;

async function collectChildPages(gateway, blockId, depth = 0, found = []) {
  for (const block of await listChildren(gateway, blockId)) {
    if (block.type === 'child_page') {
      found.push({id: block.id, title: block.child_page?.title || ''});
    } else if (block.has_children && block.type !== 'child_database' && depth < MAX_LAYOUT_DEPTH) {
      await collectChildPages(gateway, block.id, depth + 1, found);
    }
  }
  return found;
}

const normalizeTitle = (title) => title.normalize('NFC').replace(/\s+/g, ' ').trim();

async function findChildPage(gateway, parentId, title) {
  const wanted = normalizeTitle(title);
  const matches = (await collectChildPages(gateway, parentId)).filter((page) => normalizeTitle(page.title) === wanted);
  if (matches.length > 1) {
    throw new Error(
      `Multiple pages named ${JSON.stringify(title)} exist inside ${parentId}: ${matches.map((page) => page.id).join(', ')}. ` +
        'Archive the extra page in Notion or set pageId in the manifest.',
    );
  }
  return matches[0]?.id;
}

const titleRichText = (title) => [{type: 'text', text: {content: title}}];

async function findOrCreatePagePath(gateway, rootPageId, parts) {
  let parentId = rootPageId;
  for (const part of parts) {
    const existingId = await findChildPage(gateway, parentId, part);
    if (existingId) {
      parentId = existingId;
      continue;
    }
    console.log(`::notice::Creating Notion page ${JSON.stringify(part)} inside ${parentId} (no existing page with that title was found).`);
    const created = await gateway.call(`Create child page ${part}`, () => gateway.notion.pages.create({
      parent: {type: 'page_id', page_id: parentId},
      properties: {title: {type: 'title', title: titleRichText(part)}},
    }));
    parentId = created.id;
  }
  return parentId;
}

async function updatePageTitle(gateway, pageId, title) {
  await gateway.call(`Update title for ${pageId}`, () => gateway.notion.pages.update({
    page_id: pageId,
    properties: {title: {type: 'title', title: titleRichText(title)}},
  }));
}

async function appendBlocks(gateway, pageId, blocks, appendedIds) {
  for (const batch of chunk(blocks, APPEND_BATCH_SIZE)) {
    const response = await gateway.call(`Append blocks to ${pageId}`, () => gateway.notion.blocks.children.append({block_id: pageId, children: batch}));
    for (const block of response.results || []) appendedIds.push(block.id);
  }
}

async function archiveBlocks(gateway, blockIds) {
  for (const blockId of blockIds) await gateway.call(`Archive block ${blockId}`, () => gateway.notion.blocks.delete({block_id: blockId}));
}

async function replacePageBodySafely(gateway, pageId, newBlocks) {
  const existing = await listChildren(gateway, pageId);
  const existingBody = existing.filter((block) => !PRESERVED_TYPES.has(block.type));
  const appendedIds = [];
  try {
    await appendBlocks(gateway, pageId, newBlocks, appendedIds);
    await archiveBlocks(gateway, existingBody.map((block) => block.id));
  } catch (error) {
    if (appendedIds.length) {
      try {
        await archiveBlocks(gateway, appendedIds);
      } catch (rollbackError) {
        console.log(`::warning::Rollback cleanup failed after publish error: ${rollbackError.message}`);
      }
    }
    throw error;
  }
}

export async function publishManifest({manifest, workspace, notion}) {
  validateManifest(manifest);
  const gateway = new NotionGateway(notion);
  let manifestChanged = false;
  for (const [index, entry] of manifest.pages.entries()) {
    const pathParts = parseNotionPath(entry.notionPath, index);
    const sourcePath = resolveRepoPath(workspace, entry.source, `pages[${index}].source`);
    const blocks = convertMarkdown(await fs.readFile(sourcePath, 'utf8'), entry.source);
    const previousPageId = entry.pageId?.trim();
    const pageId = previousPageId || await findOrCreatePagePath(gateway, manifest.rootPageId.trim(), pathParts);
    const title = entry.title?.trim() || pathParts.at(-1);
    await updatePageTitle(gateway, pageId, title);
    await replacePageBodySafely(gateway, pageId, blocks);
    if (!previousPageId) {
      entry.pageId = pageId;
      manifestChanged = true;
    }
    console.log(`Published ${entry.source} -> ${pageId}`);
  }
  return {manifestChanged};
}
