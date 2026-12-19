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
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // Notion single-part upload limit
const MAX_LAYOUT_DEPTH = 4;
const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const REMOTE_URL = /^https?:\/\//i;
// Sub-pages and PDF file links stay when a page's Markdown body is rewritten.
const PRESERVED_TYPES = new Set(['child_page', 'child_database', 'file']);

const CONTENT_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.ico': 'image/vnd.microsoft.icon',
  '.pdf': 'application/pdf',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const textRun = (content, annotations = {}) => ({type: 'text', text: {content}, annotations});

// ---------- Paths ----------

export function resolveRepoPath(workspace, relativePath, label) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) throw new Error(`${label} must be a non-empty string.`);
  if (path.isAbsolute(relativePath)) throw new Error(`${label} must be repository-relative: ${relativePath}`);
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative !== '..' && !relative.startsWith(`..${path.sep}`)) return resolved;
  throw new Error(`${label} escapes the repository: ${relativePath}`);
}

const toPosix = (value) => value.split(path.sep).join('/');

const MAX_FOLDER_DEPTH = 10;

// Every .md and .pdf in the publish folder is published. Each subfolder that holds .md or .pdf files
// (directly or further down) becomes a page named after the folder; folders holding only images are skipped.
// Folders whose names start with a dot are ignored.
// Returns null when the folder does not exist: the repository has nothing to publish yet.
export async function findPublishFiles(workspace, publishDir) {
  const dir = resolveRepoPath(workspace, publishDir, 'publish-dir');
  const files = [];
  const walk = async (current, folders) => {
    let entries;
    try {
      entries = await fs.readdir(current, {withFileTypes: true});
    } catch (error) {
      if (error.code === 'ENOENT' && !folders.length) return false;
      throw new Error(`Cannot read publish folder ${publishDir}: ${error.message}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isFile() && /\.(md|pdf)$/i.test(entry.name)) {
        const absolutePath = path.join(current, entry.name);
        files.push({
          name: entry.name,
          title: path.basename(entry.name, path.extname(entry.name)),
          kind: /\.pdf$/i.test(entry.name) ? 'pdf' : 'markdown',
          folders,
          absolutePath,
          source: toPosix(path.relative(path.resolve(workspace), absolutePath)),
        });
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (folders.length >= MAX_FOLDER_DEPTH) throw new Error(`${publishDir} nests folders more than ${MAX_FOLDER_DEPTH} levels deep.`);
      await walk(path.join(current, entry.name), [...folders, entry.name]);
    }
    return true;
  };
  return (await walk(dir, [])) ? files : null;
}

// ---------- Markdown conversion ----------

function sanitizeRichText(richText, source) {
  if (!Array.isArray(richText)) return;
  for (const item of richText) {
    const content = item?.text?.content;
    if (typeof content === 'string' && content.length > MAX_RICH_TEXT_LENGTH) {
      throw new Error(`${source} contains text over Notion's ${MAX_RICH_TEXT_LENGTH}-character limit.`);
    }
    const link = item?.text?.link?.url;
    if (link && !SAFE_URL.test(link)) {
      console.log(`::warning file=${source}::Link to ${link} shown as plain text (Notion can't open repository links).`);
      delete item.text.link;
    }
  }
}

function validateAndSanitizeBlocks(blocks, source) {
  if (!Array.isArray(blocks) || blocks.length > MAX_BLOCKS) throw new Error(`${source} exceeds Notion's ${MAX_BLOCKS} block limit.`);
  let count = 0;
  // Notion accepts at most two levels of nested children in one append request.
  const walk = (block, location, nesting = 0) => {
    if (nesting > 2) throw new Error(`${source} nests content more than two levels deep at ${location}; Notion rejects that in one request.`);
    count += 1;
    if (count > MAX_BLOCKS) throw new Error(`${source} exceeds Notion's ${MAX_BLOCKS} block limit.`);
    const type = block?.type;
    const payload = type ? block[type] : undefined;
    if (!type || !payload) throw new Error(`${source} has an invalid block at ${location}.`);
    sanitizeRichText(payload.rich_text, source);
    if (Array.isArray(payload.children)) {
      payload.children.forEach((child, index) => walk(child, `${location}.children[${index}]`, nesting + 1));
    }
  };
  blocks.forEach((block, index) => walk(block, `blocks[${index}]`));
  return blocks;
}

// Alt text for each image URL, so it can become the image caption in Notion.
function imageAltText(markdown) {
  const alts = new Map();
  for (const match of markdown.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (match[1] && !alts.has(match[2])) alts.set(match[2], match[1]);
  }
  return alts;
}

export function convertMarkdown(markdown, source) {
  const parserErrors = [];
  const blocks = markdownToBlocks(markdown, {
    strictImageUrls: false,
    notionLimits: {truncate: false, onError: (error) => parserErrors.push(error)},
  });
  if (parserErrors.length) {
    throw new Error(`${source} exceeds a Notion content limit: ${parserErrors.map((error) => error.message).join('; ')}`);
  }
  const alts = imageAltText(markdown);
  for (const block of blocks) {
    if (block.type !== 'image') continue;
    const url = block.image.external?.url;
    const alt = alts.get(url);
    if (alt) block.image.caption = [textRun(alt)];
  }
  return validateAndSanitizeBlocks(blocks, source);
}

// Local images referenced by the page: [{block, filePath}], in page order.
export function localImages(blocks, markdownPath, workspace, source) {
  const images = [];
  for (const block of blocks) {
    if (block.type !== 'image') continue;
    const url = block.image.external?.url;
    if (!url || REMOTE_URL.test(url)) continue;
    let relative;
    try {
      relative = decodeURIComponent(url.split(/[?#]/)[0]);
    } catch {
      relative = url;
    }
    const fromRepo = toPosix(path.relative(path.resolve(workspace), path.resolve(path.dirname(markdownPath), relative)));
    images.push({block, filePath: resolveRepoPath(workspace, fromRepo, `image ${url} in ${source}`)});
  }
  return images;
}

// ---------- Notion API ----------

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
    const response = await gateway.call(`List children of ${blockId}`, () =>
      gateway.notion.blocks.children.list({block_id: blockId, page_size: PAGE_SIZE, start_cursor: cursor}),
    );
    results.push(...response.results);
    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);
  return results;
}

// Notion shows a page placed inside a column, toggle or callout as part of the parent page,
// but the API lists it under that layout block. Look through layout blocks, never into other pages.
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
const titleProperty = (title) => ({title: {type: 'title', title: [textRun(title)]}});

async function findOrCreatePage(gateway, parentId, title, cache) {
  const wanted = normalizeTitle(title);
  const cacheKey = `${parentId}\n${wanted}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  const id = await findOrCreatePageUncached(gateway, parentId, title, wanted);
  cache?.set(cacheKey, id);
  return id;
}

async function findOrCreatePageUncached(gateway, parentId, title, wanted) {
  const matches = (await collectChildPages(gateway, parentId)).filter((page) => normalizeTitle(page.title) === wanted);
  if (matches.length > 1) {
    throw new Error(
      `Multiple pages named ${JSON.stringify(title)} exist inside ${parentId}: ${matches.map((page) => page.id).join(', ')}. ` +
        'Move the extra page to the trash in Notion.',
    );
  }
  if (matches.length === 1) return matches[0].id;
  console.log(`::notice::Creating Notion page ${JSON.stringify(title)}.`);
  const created = await gateway.call(`Create page ${title}`, () =>
    gateway.notion.pages.create({parent: {type: 'page_id', page_id: parentId}, properties: titleProperty(title)}),
  );
  return created.id;
}

async function uploadFile(gateway, filePath, source) {
  const name = path.basename(filePath);
  const contentType = CONTENT_TYPES[path.extname(name).toLowerCase()];
  if (!contentType) throw new Error(`${source}: ${name} is not a file type Notion can display.`);
  let data;
  try {
    data = await fs.readFile(filePath);
  } catch (error) {
    throw new Error(`${source}: cannot read ${name}: ${error.message}`);
  }
  if (data.length > MAX_UPLOAD_BYTES) throw new Error(`${source}: ${name} is over Notion's 20 MB upload limit.`);
  const upload = await gateway.call(`Create upload for ${name}`, () =>
    gateway.notion.fileUploads.create({mode: 'single_part', filename: name, content_type: contentType}),
  );
  await gateway.call(`Upload ${name}`, () =>
    gateway.notion.fileUploads.send({
      file_upload_id: upload.id,
      file: {filename: name, data: new Blob([data], {type: contentType})},
    }),
  );
  return upload.id;
}

async function appendBlocks(gateway, parentId, blocks, appendedIds) {
  for (let index = 0; index < blocks.length; index += APPEND_BATCH_SIZE) {
    const batch = blocks.slice(index, index + APPEND_BATCH_SIZE);
    const response = await gateway.call(`Append blocks to ${parentId}`, () =>
      gateway.notion.blocks.children.append({block_id: parentId, children: batch}),
    );
    for (const block of response.results || []) appendedIds.push(block.id);
  }
}

async function deleteBlocks(gateway, blockIds) {
  for (const blockId of blockIds) await gateway.call(`Remove block ${blockId}`, () => gateway.notion.blocks.delete({block_id: blockId}));
}

// Writes the new body first, then removes the old one, so a failure never leaves a page empty.
async function replacePageBody(gateway, pageId, existing, newBlocks) {
  const oldBody = existing.filter((block) => !PRESERVED_TYPES.has(block.type)).map((block) => block.id);
  const appendedIds = [];
  try {
    await appendBlocks(gateway, pageId, newBlocks, appendedIds);
    await deleteBlocks(gateway, oldBody);
  } catch (error) {
    if (appendedIds.length) {
      try {
        await deleteBlocks(gateway, appendedIds);
      } catch (rollbackError) {
        console.log(`::warning::Could not undo a partial update of ${pageId}: ${rollbackError.message}`);
      }
    }
    throw error;
  }
}

// ---------- Publishing ----------

async function prepareMarkdown(file, workspace) {
  const markdown = await fs.readFile(file.absolutePath, 'utf8');
  const blocks = convertMarkdown(markdown, file.source);
  const images = localImages(blocks, file.absolutePath, workspace, file.source);
  for (const image of images) {
    try {
      await fs.access(image.filePath);
    } catch (error) {
      throw new Error(`${file.source}: image ${image.block.image.external.url} not found (${error.message}).`);
    }
  }
  return {blocks, images};
}

// The page whose title matches the file name is rewritten on every run.
// If a folder has the same name as the file, the file's content goes on the folder's page.
async function publishMarkdown(gateway, folderPageId, file, workspace, cache) {
  const prepared = await prepareMarkdown(file, workspace);
  const pageId = await findOrCreatePage(gateway, folderPageId, file.title, cache);
  const existing = await listChildren(gateway, pageId);
  for (const image of prepared.images) {
    const uploadId = await uploadFile(gateway, image.filePath, file.source);
    image.block.image = {type: 'file_upload', file_upload: {id: uploadId}, caption: image.block.image.caption || []};
  }
  await replacePageBody(gateway, pageId, existing, prepared.blocks);
  console.log(`Published ${file.source} -> ${pageId}`);
  return pageId;
}

const listFileBlocks = async (gateway, pageId) =>
  (await listChildren(gateway, pageId))
    .filter((block) => block.type === 'file')
    .map((block) => ({id: block.id, name: block.file?.name || ''}));

// File blocks on the folder's page with the same file name are replaced on every run.
async function publishPdf(gateway, folderPageId, file) {
  const current = (await listFileBlocks(gateway, folderPageId)).filter((entry) => entry.name === file.name);
  const uploadId = await uploadFile(gateway, file.absolutePath, file.source);
  const appended = [];
  await appendBlocks(gateway, folderPageId, [{
    type: 'file',
    file: {
      type: 'file_upload',
      file_upload: {id: uploadId},
      name: file.name,
    },
  }], appended);
  await deleteBlocks(gateway, current.map((entry) => entry.id));
  console.log(`Published ${file.source} as a file link on page ${folderPageId}`);
}

// Pages and file links are matched by name only, so nothing extra is shown in Notion.
// Removing a file from the publish folder does not remove it from Notion.
export async function publishFolder({notion, workspace, publishDir = 'publish', projectPageId, parentPageId, projectPageTitle}) {
  const gateway = new NotionGateway(notion);
  const files = await findPublishFiles(workspace, publishDir);
  // No folder at all: the repository has nothing to publish yet.
  if (!files) {
    console.log(`::notice::No ${publishDir} folder; nothing to publish.`);
    return null;
  }
  if (!files.length) console.log(`::warning::No .md or .pdf files found in ${publishDir}.`);

  const titles = new Map();
  for (const file of files.filter((entry) => entry.kind === 'markdown')) {
    const key = [...file.folders, normalizeTitle(file.title).toLowerCase()].join('/');
    if (titles.has(key)) throw new Error(`${titles.get(key)} and ${file.source} would both become the page "${file.title}". Rename one.`);
    titles.set(key, file.source);
  }

  let projectId = projectPageId?.trim();
  if (!projectId) {
    if (!parentPageId?.trim() || !projectPageTitle?.trim()) {
      throw new Error('Set project-page-id, or both parent-page-id and project-page-title.');
    }
    projectId = await findOrCreatePage(gateway, parentPageId.trim(), projectPageTitle.trim());
  }

  // Convert everything first, so a broken file stops the run before anything in Notion changes.
  for (const file of files.filter((entry) => entry.kind === 'markdown')) await prepareMarkdown(file, workspace);

  // Each folder maps to a page inside its parent folder's page; existing pages are reused.
  const cache = new Map();
  const folderPage = async (folders) => {
    let pageId = projectId;
    for (const folder of folders) pageId = await findOrCreatePage(gateway, pageId, folder, cache);
    return pageId;
  };

  for (const file of files) {
    const pageId = await folderPage(file.folders);
    if (file.kind === 'markdown') await publishMarkdown(gateway, pageId, file, workspace, cache);
    else await publishPdf(gateway, pageId, file);
  }

  return {projectPageId: projectId, published: files.length};
}
