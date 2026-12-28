import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd());
const ROOT_CONFIG_FILES = [
  'vite.config.ts',
  'vitest.config.ts',
  'tailwind.config.js',
  'postcss.config.js',
];

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

interface CommentFinding {
  file: string;
  line: number;
  kind: string;
  snippet: string;
}

function collectFiles(dirPath: string, out: string[]): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function offsetToLine(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function scanTsJsComments(relPath: string, content: string): CommentFinding[] {
  const findings: CommentFinding[] = [];
  const normalizedRel = relPath.replace(/\\/g, '/');
  const scriptKind =
    relPath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : relPath.endsWith('.js') || relPath.endsWith('.mjs') || relPath.endsWith('.cjs')
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const seenRanges = new Set<string>();
  const recordRanges = (ranges: ts.CommentRange[] | undefined) => {
    if (!ranges) return;
    for (const r of ranges) {
      const key = `${r.pos}:${r.end}`;
      if (seenRanges.has(key)) continue;
      seenRanges.add(key);
      const text = content.slice(r.pos, r.end);
      if (
        normalizedRel === 'src/cli/index.ts' &&
        r.pos === 0 &&
        text.startsWith('#!/usr/bin/env node')
      ) {
        continue;
      }
      findings.push({
        file: normalizedRel,
        line: offsetToLine(content, r.pos),
        kind: r.kind === ts.SyntaxKind.SingleLineCommentTrivia ? 'single-line' : 'multi-line',
        snippet: text.replace(/\s+/g, ' ').slice(0, 60),
      });
    }
  };

  function visit(node: ts.Node): void {
    recordRanges(ts.getLeadingCommentRanges(content, node.pos));
    recordRanges(ts.getTrailingCommentRanges(content, node.end));
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  }

  visit(sourceFile);

  return findings;
}

function scanCssComments(relPath: string, content: string): CommentFinding[] {
  const findings: CommentFinding[] = [];
  const normalizedRel = relPath.replace(/\\/g, '/');
  const re = /\/\*[\s\S]*?\*\//g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    findings.push({
      file: normalizedRel,
      line: offsetToLine(content, match.index),
      kind: 'css-comment',
      snippet: match[0].replace(/\s+/g, ' ').slice(0, 60),
    });
  }
  return findings;
}

function scanHtmlComments(relPath: string, content: string): CommentFinding[] {
  const findings: CommentFinding[] = [];
  const normalizedRel = relPath.replace(/\\/g, '/');
  const re = /<!--[\s\S]*?-->/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    findings.push({
      file: normalizedRel,
      line: offsetToLine(content, match.index),
      kind: 'html-comment',
      snippet: match[0].replace(/\s+/g, ' ').slice(0, 60),
    });
  }
  return findings;
}

export function auditRepositoryComments(): CommentFinding[] {
  const files: string[] = [];
  collectFiles(path.join(REPO_ROOT, 'src'), files);
  collectFiles(path.join(REPO_ROOT, 'tests'), files);
  collectFiles(path.join(REPO_ROOT, 'scripts'), files);
  for (const cfg of ROOT_CONFIG_FILES) {
    const full = path.join(REPO_ROOT, cfg);
    if (fs.existsSync(full)) files.push(full);
  }

  const allFindings: CommentFinding[] = [];
  for (const fullPath of files) {
    const rel = path.relative(REPO_ROOT, fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const content = fs.readFileSync(fullPath, 'utf8');

    if (TS_JS_EXTS.has(ext)) {
      allFindings.push(...scanTsJsComments(rel, content));
      const normalized = rel.replace(/\\/g, '/');
      if (
        normalized === 'src/server/lab/driftLabRouter.ts' ||
        normalized === 'src/server/lab/labTemplates.ts' ||
        normalized === 'src/server/lab/labSpaAndAuthTemplates.ts'
      ) {
        allFindings.push(...scanHtmlComments(rel, content));
      }
    } else if (ext === '.css') {
      allFindings.push(...scanCssComments(rel, content));
    } else if (ext === '.html' || ext === '.htm') {
      allFindings.push(...scanHtmlComments(rel, content));
    }
  }

  return allFindings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

describe('Zero-comments repository policy', () => {
  it('contains zero code comments across src/**, tests/**, scripts/**, and root config files', () => {
    const findings = auditRepositoryComments();
    if (findings.length > 0) {
      const byFile = new Map<string, number>();
      for (const f of findings) {
        byFile.set(f.file, (byFile.get(f.file) ?? 0) + 1);
      }
      const summary = Array.from(byFile.entries())
        .map(([file, count]) => `${file}: ${count}`)
        .join('\n');
      expect(findings, `Found ${findings.length} code comment(s):\n${summary}`).toEqual([]);
    }
    expect(findings).toEqual([]);
  });
});
