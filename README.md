# Notion Markdown Publisher

## Goal

Publish selected Markdown files from a GitHub repository to dedicated Notion pages while keeping GitHub as the source of truth.

## Purpose

This repository is a reusable Action only. Each project repository controls its own manifest, selected files, page mappings, root page, and encrypted `NOTION_TOKEN` secret.

## Plan

1. A project repository defines `.notion-markdown/pages.json` with one `rootPageId` and explicit source-to-path mappings.
2. A project workflow calls this action and passes `NOTION_TOKEN` from Actions secrets.
3. The action validates content against Notion limits before writes.
4. Missing path pages are created beneath the configured root page.
5. Generated page IDs are written back to the project manifest.

## Implementation

- `action.yml`: composite action contract and `manifest-changed` output.
- `src/index.js`: runtime entrypoint.
- `src/publisher.js`: validation, sanitization, path containment, Notion write flow, and retry behavior.
- `test/publisher.test.js`: behavior tests for safe publishing and limits.

### Safety behavior

- Notion token is read from an encrypted Actions secret.
- Repository path traversal is blocked.
- Relative and unsupported links are sanitized in-place (text kept, link removed) with `::warning` output.
- Nested lists deeper than two levels are rejected before writes.
- Existing child pages/databases are preserved while page body content is replaced.
- Replacement appends new blocks before archiving old blocks; on append failure, already-appended blocks are rolled back.
- Requests are throttled and retried for transient/rate-limit failures in `NotionGateway`.
- Notion SDK retries are disabled (`retry: false`) to avoid duplicate retry loops.

## Manifest example

```json
{
  "rootPageId": "replace-with-project-root-page-id",
  "pages": [
    {
      "source": "docs/client-overview.md",
      "notionPath": "Client Documents/Overview",
      "title": "Project Overview"
    }
  ]
}
```

## Consumer setup

Copy `examples/sync-notion.yml` into the project repository as `.github/workflows/sync-notion.yml`, and `examples/pages.json` into `.notion-markdown/pages.json`.

## Local boundary

This action runs in GitHub Actions runners. No code is installed on your local machine unless you explicitly clone or run this repository yourself.
