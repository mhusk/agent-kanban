import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAX_ENTRY_CHUNK_BYTES = 450 * 1024;
const MAX_INITIAL_JS_BYTES = 750 * 1024;

function extractInitialAssetPaths(html: string): { entry: string; preloads: string[] } {
  const entryMatch = /<script\s+type="module"[^>]*\ssrc="\/([^"]+)"/.exec(html);
  if (!entryMatch?.[1]) {
    throw new Error('Could not find module entry script in built index.html');
  }

  const preloads: string[] = [];
  const preloadRegex = /<link\s+rel="modulepreload"[^>]*\shref="\/([^"]+)"/g;
  for (const match of html.matchAll(preloadRegex)) {
    if (match[1]) {
      preloads.push(match[1]);
    }
  }

  return { entry: entryMatch[1], preloads };
}

describe('web bundle budget', () => {
  it('splits routes, dialogs, and TipTap while keeping the initial bundle within budget and free of cron-parser', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'agent-kanban-web-budget-'));
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await build({
        root: WEB_ROOT,
        configFile: path.join(WEB_ROOT, 'vite.config.ts'),
        mode: 'production',
        logLevel: 'silent',
        build: {
          outDir,
          emptyOutDir: true,
        },
      });

      const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');
      const { entry, preloads } = extractInitialAssetPaths(html);

      const entryPath = path.join(outDir, entry);
      const entrySize = statSync(entryPath).size;
      expect(entrySize).toBeLessThanOrEqual(MAX_ENTRY_CHUNK_BYTES);

      const initialPaths = [entry, ...preloads];
      const totalInitialBytes = initialPaths.reduce(
        (sum, relPath) => sum + statSync(path.join(outDir, relPath)).size,
        0,
      );
      expect(totalInitialBytes).toBeLessThanOrEqual(MAX_INITIAL_JS_BYTES);

      const initialCode = initialPaths
        .map((relPath) => readFileSync(path.join(outDir, relPath), 'utf8'))
        .join('\n');

      expect(initialCode).not.toMatch(/CronExpressionParser|cron-parser/i);
      expect(initialCode).not.toMatch(/prosemirror|tiptap|linkifyjs/i);

      const assetsDir = path.join(outDir, 'assets');
      const jsFiles = readdirSync(assetsDir).filter((file) => file.endsWith('.js'));

      const expectedChunkPrefixes = [
        'KanbanBoardPage-',
        'TodoPage-',
        'ActivePage-',
        'DonePage-',
        'SchedulePage-',
        'AnalyticsPage-',
        'SettingsPage-',
        'CardDetailPage-',
        'CardDetailDrawer-',
        'CommandPalette-',
        'QuickAddModal-',
        'QuickActionPopover-',
        'ShortcutsHelpModal-',
        'DescriptionField-',
      ];
      for (const prefix of expectedChunkPrefixes) {
        expect(
          jsFiles.some((file) => file.startsWith(prefix)),
          `Expected a split JS chunk starting with ${prefix}`,
        ).toBe(true);
      }

      for (const file of jsFiles) {
        const content = readFileSync(path.join(assetsDir, file), 'utf8');
        expect(content, `Unexpected cron-parser bundle content in ${file}`).not.toMatch(
          /CronExpressionParser|cron-parser/i,
        );
      }
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);
});
