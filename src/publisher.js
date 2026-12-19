import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import martian from '@tryfabric/martian';
import {isNotionClientError} from '@notionhq/client';

const {markdownToBlocks} = martian;

// Bump when the way pages are rendered changes, so every page is republished once.
const FORMAT_VERSION = '2';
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
const PRESERVED_TYPES = new Set(['child_page', 'child_database']);
const MARKER_PREFIX = 'Published from GitHub: ';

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
const sha = (...parts) => {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex').slice(0, 12);
};
const plainText = (richText = []) => richText.map((part) => part.plain_text ?? part.text?.content ?? '').join('');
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

// Every .md and .pdf directly inside the publish folder is published.
// Subfolders are for assets such as images and are not published themselves.
// Returns null when the folder does not exist: the repository has nothing to publish yet.
export async function findPublishFiles(workspace, publishDir) {
  const dir = resolveRepoPath(workspace, publishDir, 'publish-dir');
  let entries;
  try {
    entries = await fs.readdir(dir, {withFileTypes: true});
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Cannot read publish folder ${publishDir}: ${error.message}`);
  }
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /\.(md|pdf)$/i.test(name))
    .sort((a, b) => a.localeCompare(b));
  return files.map((name) => ({
    name,
    title: path.basename(name, path.extname(name)),
    kind: /\.pdf$/i.test(name) ? 'pdf' : 'markdown',
    absolutePath: path.join(dir, name),
    source: toPosix(path.relative(path.resolve(workspace), path.join(dir, name))),
  }));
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

function markerBlock(source, hash) {
  return {
    type: 'paragraph',
    paragraph: {
      rich_text: [textRun(`${MARKER_PREFIX}${source} · ${hash}`, {italic: true, color: 'gray'})],
    },
  };
}

export function parseMarker(text) {
  if (!text.startsWith(MARKER_PREFIX)) return undefined;
  const [source, hash] = text.slice(MARKER_PREFIX.length).split(' · ');
  return source ? {source: source.trim(), hash: (hash || '').trim()} : undefined;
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

async function findOrCreatePage(gateway, parentId, title) {
  const wanted = normalizeTitle(title);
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

function findMarker(blocks) {
  for (const block of [...blocks].reverse()) {
    if (block.type !== 'paragraph') continue;
    const marker = parseMarker(plainText(block.paragraph?.rich_text));
    if (marker) return marker;
  }
  return undefined;
}

function fileMarker(block) {
  if (block.type !== 'file') return undefined;
  return parseMarker(plainText(block.file?.caption));
}

// ---------- Publishing ----------

async function prepareMarkdown(file, workspace) {
  const markdown = await fs.readFile(file.absolutePath, 'utf8');
  const blocks = convertMarkdown(markdown, file.source);
  const images = localImages(blocks, file.absolutePath, workspace, file.source);
  const imageBytes = [];
  for (const image of images) {
    try {
      imageBytes.push(await fs.readFile(image.filePath));
    } catch (error) {
      throw new Error(`${file.source}: image ${image.block.image.external.url} not found (${error.message}).`);
    }
  }
  return {blocks, images, hash: sha(FORMAT_VERSION, markdown, ...imageBytes)};
}

async function publishMarkdown(gateway, projectPageId, file, workspace, force) {
  const prepared = await prepareMarkdown(file, workspace);
  const pageId = await findOrCreatePage(gateway, projectPageId, file.title);
  const existing = await listChildren(gateway, pageId);
  const marker = findMarker(existing);
  if (!force && marker?.hash === prepared.hash) {
    console.log(`Unchanged: ${file.source}`);
    return pageId;
  }
  for (const image of prepared.images) {
    const uploadId = await uploadFile(gateway, image.filePath, file.source);
    image.block.image = {type: 'file_upload', file_upload: {id: uploadId}, caption: image.block.image.caption || []};
  }
  await replacePageBody(gateway, pageId, existing, [...prepared.blocks, {type: 'divider', divider: {}}, markerBlock(file.source, prepared.hash)]);
  console.log(`Published ${file.source} -> ${pageId}`);
  return pageId;
}

async function publishPdf(gateway, projectPageId, file, existingFileBlocks, force) {
  const data = await fs.readFile(file.absolutePath);
  const hash = sha(FORMAT_VERSION, data);
  const current = existingFileBlocks.filter((entry) => entry.marker.source === file.source);
  if (!force && current.length === 1 && current[0].marker.hash === hash) {
    console.log(`Unchanged: ${file.source}`);
    return;
  }
  const uploadId = await uploadFile(gateway, file.absolutePath, file.source);
  const appended = [];
  await appendBlocks(gateway, projectPageId, [{
    type: 'file',
    file: {
      type: 'file_upload',
      file_upload: {id: uploadId},
      name: file.name,
      caption: [textRun(`${MARKER_PREFIX}${file.source} · ${hash}`, {italic: true, color: 'gray'})],
    },
  }], appended);
  await deleteBlocks(gateway, current.map((entry) => entry.id));
  console.log(`Published ${file.source} as a file link on the project page`);
}

export async function publishFolder({notion, workspace, publishDir = 'publish', projectPageId, parentPageId, projectPageTitle, force = false}) {
  const gateway = new NotionGateway(notion);
  const files = await findPublishFiles(workspace, publishDir);
  // No folder at all: leave Notion alone, so a repository that has not started publishing never removes anything.
  if (!files) {
    console.log(`::notice::No ${publishDir} folder; nothing to publish.`);
    return null;
  }
  if (!files.length) console.log(`::warning::No .md or .pdf files found in ${publishDir}.`);

  const titles = new Map();
  for (const file of files.filter((entry) => entry.kind === 'markdown')) {
    const key = normalizeTitle(file.title).toLowerCase();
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

  const published = new Set(files.map((file) => file.source));
  const projectBlocks = await listChildren(gateway, projectId);
  const fileBlocks = projectBlocks.map((block) => ({id: block.id, marker: fileMarker(block)})).filter((entry) => entry.marker);

  for (const file of files) {
    if (file.kind === 'markdown') await publishMarkdown(gateway, projectId, file, workspace, force);
    else await publishPdf(gateway, projectId, file, fileBlocks, force);
  }

  // GitHub is the source of truth: remove what this action published earlier for files no longer in the folder.
  // Pages and files without the "Published from GitHub" marker are never touched.
  for (const entry of fileBlocks.filter((item) => !published.has(item.marker.source))) {
    await deleteBlocks(gateway, [entry.id]);
    console.log(`Removed file link for ${entry.marker.source} (no longer in ${publishDir})`);
  }
  for (const page of await collectChildPages(gateway, projectId)) {
    const marker = findMarker(await listChildren(gateway, page.id));
    if (marker && !published.has(marker.source)) {
      await gateway.call(`Move ${page.title} to trash`, () => gateway.notion.pages.update({page_id: page.id, in_trash: true}));
      console.log(`Moved page "${page.title}" to the Notion trash (${marker.source} is no longer in ${publishDir})`);
    }
  }

  return {projectPageId: projectId, published: files.length};
}
