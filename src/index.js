import fs from 'node:fs/promises';
import path from 'node:path';
import {Client} from '@notionhq/client';
import {publishManifest, readManifest, resolveRepoPath} from './publisher.js';

const workspace = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd());
const manifestInput = process.env.NOTION_MARKDOWN_MANIFEST || '.notion-markdown/pages.json';
const manifestPath = resolveRepoPath(workspace, manifestInput, 'manifest path');
const token = (process.env.NOTION_TOKEN || '').trim();

if (!token) {
  throw new Error('NOTION_TOKEN is required. Pass it from an encrypted Actions secret.');
}

const notion = new Client({auth: token, retry: false});
const manifest = await readManifest(manifestPath);
const {manifestChanged} = await publishManifest({manifest, workspace, notion});

if (manifestChanged) {
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

if (process.env.GITHUB_OUTPUT) {
  await fs.appendFile(process.env.GITHUB_OUTPUT, `manifest-changed=${manifestChanged ? 'true' : 'false'}\n`);
}
