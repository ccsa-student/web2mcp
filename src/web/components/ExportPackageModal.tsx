import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Download,
  FileCode2,
  FileJson,
  Loader2,
  Package,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import type { ExportedFile, PortableExportBundle, SiteBlueprint } from '../../shared/types';
import { api } from '../api/client';
import { buildZipBlob } from '../utils/zipBuilder';
import { cn, CopyButton, ErrorBanner, Modal } from './ui';

interface ExportPackageModalProps {
  open: boolean;
  site: SiteBlueprint;
  onClose: () => void;
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
}

const FILE_ORDER = [
  'server.mjs',
  'blueprint.json',
  'package.json',
  'Dockerfile',
  '.env.example',
  'README.md',
];

function sortExportFiles(files: ExportedFile[]): ExportedFile[] {
  return [...files].sort((a, b) => {
    const ai = FILE_ORDER.indexOf(a.path);
    const bi = FILE_ORDER.indexOf(b.path);
    const ar = ai === -1 ? FILE_ORDER.length : ai;
    const br = bi === -1 ? FILE_ORDER.length : bi;
    if (ar !== br) return ar - br;
    return a.path.localeCompare(b.path);
  });
}

function triggerBlobDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerDownload(filename: string, content: string, mimeType: string): void {
  triggerBlobDownload(filename, new Blob([content], { type: mimeType }));
}

export const ExportPackageModal: React.FC<ExportPackageModalProps> = ({
  open,
  site,
  onClose,
  onToast,
}) => {
  const [includeDocker, setIncludeDocker] = useState(true);
  const [bundle, setBundle] = useState<PortableExportBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string>('server.mjs');

  const fetchBundle = useCallback(
    async (docker: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const result = await api.getExportBundle(site.slug, { includeDocker: docker });
        setBundle(result);
        const sorted = sortExportFiles(result.files);
        setActivePath((prev) =>
          sorted.some((f) => f.path === prev) ? prev : (sorted[0]?.path ?? ''),
        );
      } catch (err) {
        setBundle(null);
        setError(err instanceof Error ? err.message : 'Failed to build export bundle');
      } finally {
        setLoading(false);
      }
    },
    [site.slug],
  );

  useEffect(() => {
    if (!open) return;
    void fetchBundle(includeDocker);
  }, [open, includeDocker, fetchBundle]);

  const sortedFiles = useMemo(
    () => (bundle ? sortExportFiles(bundle.files) : []),
    [bundle],
  );

  const activeFile = useMemo(
    () => sortedFiles.find((f) => f.path === activePath) ?? sortedFiles[0] ?? null,
    [sortedFiles, activePath],
  );

  const cliCommand = `web2mcp export ${site.slug} --out ./${site.slug}-mcp${includeDocker ? '' : ' --no-docker'}`;

  const handleDownloadFile = () => {
    if (!activeFile) return;
    const baseName = activeFile.path.split('/').pop() || activeFile.path;
    const mime = baseName.endsWith('.json')
      ? 'application/json;charset=utf-8'
      : baseName.endsWith('.md')
        ? 'text/markdown;charset=utf-8'
        : 'text/plain;charset=utf-8';
    triggerDownload(baseName, activeFile.content, mime);
    onToast('success', `Downloaded ${baseName}`);
  };

  const handleDownloadZip = () => {
    if (!bundle) return;
    const filename = `web2mcp-${bundle.slug}.zip`;
    const blob = buildZipBlob(bundle.files);
    triggerBlobDownload(filename, blob);
    onToast('success', `Downloaded ${filename}`, `${bundle.files.length} files packed in zip.`);
  };

  const handleDownloadBundleJson = () => {
    if (!bundle) return;
    const filename = `${site.slug}-mcp-bundle.json`;
    triggerDownload(filename, JSON.stringify(bundle, null, 2), 'application/json;charset=utf-8');
    onToast('success', `Downloaded ${filename}`);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Export Standalone MCP Server"
      subtitle={`Generate a portable, self-contained Node.js MCP package for ${site.name}.`}
      maxWidth="max-w-5xl"
    >
      <div className="min-w-0 space-y-4">
        <div className="flex flex-col gap-3 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-[#1C1D1F]">
              <input
                type="checkbox"
                checked={includeDocker}
                onChange={(e) => setIncludeDocker(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-300/90 bg-[#FFFFFF] text-emerald-500 focus:ring-[#386BE5]/25"
              />
              Include Dockerfile
            </label>
            {bundle && (
              <span className="inline-flex items-center gap-1 rounded bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] text-[#505967]">
                <Package className="h-3 w-3 text-emerald-600" />
                {bundle.files.length} files
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void fetchBundle(includeDocker)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1C1D1F] transition hover:bg-[#F3F4F5] disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
              Refresh
            </button>
            <button
              type="button"
              onClick={handleDownloadBundleJson}
              disabled={!bundle || loading}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-xs font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5] disabled:opacity-50"
            >
              <FileJson className="h-3.5 w-3.5" />
              Download Bundle JSON
            </button>
            <button
              type="button"
              onClick={handleDownloadZip}
              disabled={!bundle || loading}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#111315] disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5" />
              Download .zip
            </button>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-emerald-700">
              {cliCommand}
            </code>
          </div>
          <CopyButton text={cliCommand} label="Copy CLI" size="xs" className="shrink-0 self-start sm:self-auto" />
        </div>

        {bundle && bundle.redactedHeaders.length > 0 && (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3.5 text-amber-900"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-xs font-semibold text-amber-900">
                  Sensitive Headers Redacted for Safety
                </div>
                <p className="text-[11px] leading-relaxed text-amber-900/85">
                  Raw secret values were replaced with environment variable placeholders before
                  export. Configure these variables in your runtime environment or{' '}
                  <code className="font-mono">.env</code> file before launching the server.
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {bundle.redactedHeaders.map((header) => (
                    <span
                      key={header}
                      className="rounded border border-amber-500/30 bg-[#FAFAFB] px-2 py-0.5 font-mono text-[10px] text-amber-800 [overflow-wrap:anywhere]"
                    >
                      {header}
                    </span>
                  ))}
                </div>
                {bundle.envVars.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[10px] font-medium uppercase tracking-wider text-amber-300/80">
                      Env Vars:
                    </span>
                    {bundle.envVars.map((envVar) => (
                      <span
                        key={envVar}
                        className="rounded border border-amber-500/25 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-900 [overflow-wrap:anywhere]"
                      >
                        ${`{${envVar}}`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

        {loading && !bundle ? (
          <div className="flex min-h-[280px] flex-col items-center justify-center rounded-md border border-[#E4E7EC] bg-[#FAFAFB] p-8">
            <Loader2 className="mb-3 h-6 w-6 animate-spin text-emerald-600" />
            <div className="text-xs text-[#707781]">Building standalone MCP package…</div>
          </div>
        ) : sortedFiles.length > 0 ? (
          <div className="min-w-0 overflow-hidden rounded-md border border-[#E4E7EC] bg-[#FAFAFB]">
            <div className="flex items-center gap-1 overflow-x-auto border-b border-[#E4E7EC] bg-white/72 p-1.5">
              {sortedFiles.map((file) => {
                const selected = file.path === activeFile?.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setActivePath(file.path)}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 font-mono text-[11px] font-medium transition',
                      selected
                        ? 'bg-[#FFFFFF] text-emerald-700'
                        : 'text-[#707781] hover:bg-zinc-900/[0.05] hover:text-[#1C1D1F]',
                    )}
                  >
                    <FileCode2 className="h-3 w-3 shrink-0" />
                    {file.path}
                  </button>
                );
              })}
            </div>

            {activeFile && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E7EC] bg-[#FAFAFB] px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-xs font-medium text-[#1C1D1F]">
                      {activeFile.path}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[#707781]">
                      {activeFile.content.split('\n').length} lines ·{' '}
                      {activeFile.content.length.toLocaleString()} bytes
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <CopyButton text={activeFile.content} label="Copy File" size="xs" />
                    <button
                      type="button"
                      onClick={handleDownloadFile}
                      className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300/70 bg-white/72 px-2 py-1 text-[11px] text-[#1C1D1F] transition hover:border-zinc-400/70 hover:bg-white/90"
                    >
                      <Download className="h-3.5 w-3.5 text-[#707781]" />
                      Download File
                    </button>
                  </div>
                </div>
                <pre className="max-h-[380px] max-w-full overflow-auto p-4 font-mono text-[11px] leading-relaxed text-[#505967]">
                  {activeFile.content}
                </pre>
              </>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  );
};
