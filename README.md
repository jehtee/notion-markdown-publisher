# Notion Markdown Publisher

A GitHub Action that publishes a repository's `publish/` folder to a Notion project page. GitHub is the source of truth.

## What it does

- Every `.md` file in `publish/` becomes a Notion page inside the project page, titled with the file name (`vision-trg.md` becomes the page `vision-trg`).
- Images the Markdown references, such as `![Roadmap](road-map-01.png)`, are uploaded to Notion, so they display even when the repository is private. Paths are relative to the Markdown file and can point anywhere in the repository. The alt text becomes the image caption. Images on the web (`https://…`) are linked as they are.
- Every `.pdf` file in `publish/` is uploaded and shown as a file link (not a preview) at the bottom of its folder's page.
- Every run republishes every file, so Notion always matches `publish/`.
- Folders in `publish/` become pages, so the Notion page tree follows the folder tree. `publish/clients/ispa/plan.md` becomes the page `plan` inside `ispa` inside `clients` inside the project page. Existing pages with those names are reused; missing ones are created.
- Folders that hold no `.md` or `.pdf` files (such as an `images/` folder) are not turned into pages. Folders whose names start with a dot are ignored.
- A Markdown file named like a folder next to it (`clients.md` beside `clients/`) becomes the content of that folder's page.

Pages and file links are matched by name, and nothing extra is added to them in Notion. So:

- A page in the same place with the same title as a Markdown file is overwritten, even if you made it by hand. Edits made in Notion to a published page are overwritten by the next run.
- A file link on the folder's page with the same name as a PDF is replaced.
- Removing or renaming a file in `publish/` does not remove the old page or file link. Delete it in Notion.
- Pages and notes with other names are left alone.

## Set up a project repository

1. In Notion, create an internal integration, and share the page that holds your project pages with it (••• → Connections).
2. In the repository, add the integration token as the Actions secret `NOTION_TOKEN` (Settings → Secrets and variables → Actions).
3. Copy [`examples/sync-notion.yml`](examples/sync-notion.yml) to `.github/workflows/sync-notion.yml` and set:
   - `parent-page-id`: the ID of the Notion page that holds the project pages (the last 32 characters of its link).
   - `project-page-title`: the title of this repository's project page. If no page with that title exists inside the parent page, it is created. Pages inside columns or toggles are found too.
4. Put files in `publish/` and push. You can also run the workflow by hand.

Instead of `parent-page-id` and `project-page-title`, you can give `project-page-id` directly.

Repositories set up with the older `.notion-markdown/pages.json` keep working without changes: when the workflow doesn't set the page inputs, the action takes the parent page from `rootPageId`, and the project page from `projectPage` or the first part of the first `notionPath`. The rest of that file is ignored; the `publish/` folder decides what is published.

## Limits

- Files are uploaded one at a time, up to 20 MB each.
- Lists nested more than three levels deep stop the run with a message naming the file.
- Text longer than 2,000 characters in one paragraph stops the run.
- Links to other files in the repository are shown as plain text, with a warning in the run log.
- If a file can't be converted or an image is missing, the run stops before anything in Notion changes.

## Development

`npm ci && npm test`. The action is in `action.yml`, the entry point in `src/index.js`, and the publishing logic in `src/publisher.js`.
