import path from 'node:path';
import {Client} from '@notionhq/client';
import {publishFolder} from './publisher.js';

const env = (name) => (process.env[name] || '').trim();
const token = env('NOTION_TOKEN');
if (!token) {
  throw new Error('NOTION_TOKEN is required. Pass it from an encrypted Actions secret.');
}

const result = await publishFolder({
  notion: new Client({auth: token, retry: false}),
  workspace: path.resolve(process.env.GITHUB_WORKSPACE || process.cwd()),
  publishDir: env('PUBLISH_DIR') || 'publish',
  projectPageId: env('PROJECT_PAGE_ID'),
  parentPageId: env('PARENT_PAGE_ID'),
  projectPageTitle: env('PROJECT_PAGE_TITLE'),
  force: env('FORCE') === 'true',
});

console.log(`Done: ${result.published} file(s) in the publish folder, project page ${result.projectPageId}.`);
