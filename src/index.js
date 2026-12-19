import fs from 'node:fs/promises';
import path from 'node:path';
import {Client} from '@notionhq/client';
import {publishFolder} from './publisher.js';

const env = (name) => (process.env[name] || '').trim();
const token = env('NOTION_TOKEN');
if (!token) {
  throw new Error('NOTION_TOKEN is required. Pass it from an encrypted Actions secret.');
}

const workspace = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd());
let parentPageId = env('PARENT_PAGE_ID');
let projectPageTitle = env('PROJECT_PAGE_TITLE');

// Older setups name the pages in .notion-markdown/pages.json. Read only where to publish from it:
// rootPageId is the parent page, and the project page is "projectPage" or the first part of the first notionPath.
if (!env('PROJECT_PAGE_ID') && !(parentPageId && projectPageTitle)) {
  const manifestPath = path.resolve(workspace, env('NOTION_MARKDOWN_MANIFEST') || '.notion-markdown/pages.json');
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Set parent-page-id and project-page-title in the workflow (no usable ${path.relative(workspace, manifestPath)}: ${error.message}).`);
  }
  const firstPath = manifest.pages?.[0]?.notionPath;
  const firstPart = Array.isArray(firstPath) ? firstPath[0] : String(firstPath || '').split('/')[0];
  parentPageId ||= String(manifest.rootPageId || '').trim();
  projectPageTitle ||= String(manifest.projectPage || firstPart || '').trim();
  console.log(`Using ${path.relative(workspace, manifestPath)}: project page "${projectPageTitle}" inside ${parentPageId}.`);
}

const result = await publishFolder({
  notion: new Client({auth: token, retry: false}),
  workspace,
  publishDir: env('PUBLISH_DIR') || 'publish',
  projectPageId: env('PROJECT_PAGE_ID'),
  parentPageId,
  projectPageTitle,
  force: env('FORCE') === 'true',
});

if (result) console.log(`Done: ${result.published} file(s) in the publish folder, project page ${result.projectPageId}.`);
