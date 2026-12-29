import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Braces,
  Check,
  CheckCircle2,
  Copy,
  Info,
  Loader2,
  MousePointerClick,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type { HealTier, SiteStatus, ToolSpec, ValueType } from '../../shared/types';

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return 'never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.getTime() === 0) return 'never';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return date.toLocaleDateString();
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export const StatusBadge: React.FC<{
  status: SiteStatus | 'unknown';
  compact?: boolean;
}> = ({ status, compact }) => {
  const styles: Record<string, { bg: string; dot: string; label: string }> = {
    healthy: {
      bg: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/30',
      dot: 'bg-emerald-500',
      label: 'healthy',
    },
    healed: {
      bg: 'bg-sky-500/12 text-sky-700 border-sky-500/30',
      dot: 'bg-sky-500',
      label: 'healed',
    },
    degraded: {
      bg: 'bg-amber-500/15 text-amber-800 border-amber-500/35',
      dot: 'bg-amber-500',
      label: 'degraded',
    },
    broken: {
      bg: 'bg-rose-500/12 text-rose-700 border-rose-500/30',
      dot: 'bg-rose-500',
      label: 'broken',
    },
    discovering: {
      bg: 'bg-violet-500/12 text-violet-700 border-violet-500/30',
      dot: 'bg-violet-500 animate-pulse',
      label: 'discovering',
    },
    unknown: {
      bg: 'bg-zinc-500/10 text-zinc-600 border-zinc-400/35',
      dot: 'bg-zinc-400',
      label: 'unknown',
    },
  };
  const cfg = styles[status] ?? styles.unknown;

  if (compact) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide backdrop-blur-sm',
          cfg.bg,
        )}
      >
        <span className={cn('h-1.5 w-1.5 rounded-full', cfg.dot)} />
        {cfg.label}
      </span>
    );
  }

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize backdrop-blur-sm',
        cfg.bg,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', cfg.dot)} />
      {cfg.label}
    </span>
  );
};

export const TierBadge: React.FC<{ tier: HealTier; short?: boolean }> = ({ tier, short }) => {
  if (tier === 1) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-xs font-medium text-emerald-700">
        <ShieldCheck className="h-3 w-3" />
        {short ? 'Tier 1' : 'Tier 1 Fallback'}
      </span>
    );
  }
  if (tier === 2) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-800">
        <Wrench className="h-3 w-3" />
        {short ? 'Tier 2' : 'Tier 2 Deterministic'}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-violet-500/30 bg-violet-500/12 px-2 py-0.5 text-xs font-medium text-violet-700">
      <Sparkles className="h-3 w-3" />
      {short ? 'Tier 3' : 'Tier 3 LLM'}
    </span>
  );
};

export const CanaryBadge: React.FC<{ passed: boolean }> = ({ passed }) =>
  passed ? (
    <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-700">
      <ShieldCheck className="h-3 w-3 shrink-0" />
      Canary Verified
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-rose-700">
      <ShieldAlert className="h-3 w-3 shrink-0" />
      Canary Rejected
    </span>
  );

export const ToolModeBadges: React.FC<{
  tool: Pick<ToolSpec, 'sourceMode' | 'method' | 'isGraphql' | 'kind'>;
}> = ({ tool }) => (
  <>
    {tool.sourceMode === 'json_api' && (
      <span className="inline-flex items-center gap-1 rounded-md border border-cyan-600/25 bg-cyan-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-cyan-800">
        <Zap className="h-2.5 w-2.5 shrink-0" />
        Direct JSON API
      </span>
    )}
    {tool.isGraphql && (
      <span className="inline-flex items-center gap-1 rounded-md border border-fuchsia-600/25 bg-fuchsia-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-fuchsia-800">
        <Braces className="h-2.5 w-2.5 shrink-0" />
        GraphQL
      </span>
    )}
    {tool.method === 'POST' && !tool.isGraphql && (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-600/25 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-800">
        <Send className="h-2.5 w-2.5 shrink-0" />
        POST API
      </span>
    )}
    {tool.kind === 'action' && (
      <span className="inline-flex items-center gap-1 rounded-md border border-indigo-600/25 bg-indigo-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-indigo-800">
        <MousePointerClick className="h-2.5 w-2.5 shrink-0" />
        Action Macro
      </span>
    )}
  </>
);

export const ValueTypeBadge: React.FC<{ type: ValueType }> = ({ type }) => {
  const colorMap: Record<ValueType, string> = {
    text: 'bg-white/70 text-zinc-700 border-zinc-300/80',
    price: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/30',
    currency: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/30',
    url: 'bg-sky-500/12 text-sky-700 border-sky-500/30',
    image: 'bg-indigo-500/12 text-indigo-700 border-indigo-500/30',
    email: 'bg-cyan-500/12 text-cyan-800 border-cyan-600/25',
    date: 'bg-amber-500/15 text-amber-800 border-amber-500/35',
    number: 'bg-violet-500/12 text-violet-700 border-violet-500/30',
    boolean: 'bg-fuchsia-500/12 text-fuchsia-800 border-fuchsia-600/25',
  };
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide',
        colorMap[type] ?? colorMap.text,
      )}
    >
      {type}
    </span>
  );
};

export const CopyButton: React.FC<{
  text: string;
  label?: string;
  className?: string;
  size?: 'sm' | 'xs';
}> = ({ text, label = 'Copy', className, size = 'sm' }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className={cn(
        'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-white/80 bg-white/70 text-zinc-700 shadow-sm backdrop-blur-md transition hover:border-zinc-300/80 hover:bg-white/90 hover:text-zinc-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/35',
        size === 'xs' ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs',
        className,
      )}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          <span className="truncate text-emerald-700">Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <span className="truncate">{label}</span>
        </>
      )}
    </button>
  );
};

export const ErrorBanner: React.FC<{
  message: string;
  title?: string;
  onDismiss?: () => void;
}> = ({ message, title = 'Error', onDismiss }) => (
  <div
    role="alert"
    className="flex items-start gap-3 rounded-xl border border-rose-500/30 bg-rose-50/80 px-4 py-3 text-sm text-rose-800 shadow-sm backdrop-blur-md"
  >
    <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
    <div className="min-w-0 flex-1">
      <div className="font-medium text-rose-900">{title}</div>
      <div className="mt-0.5 break-words text-xs text-rose-800/90">{message}</div>
    </div>
    {onDismiss && (
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss error"
        className="rounded-md p-0.5 text-rose-600/70 transition hover:bg-rose-500/15 hover:text-rose-900"
      >
        <X className="h-4 w-4" />
      </button>
    )}
  </div>
);

export const EmptyState: React.FC<{
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}> = ({ icon, title, description, action }) => (
  <div className="glass-panel flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-300/80 px-6 py-14 text-center">
    <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-white/90 bg-white/80 text-zinc-600 shadow-sm">
      {icon}
    </div>
    <h3 className="text-sm font-semibold text-zinc-900">{title}</h3>
    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-zinc-600">{description}</p>
    {action && <div className="mt-5">{action}</div>}
  </div>
);

export const SectionHeader: React.FC<{
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}> = ({ title, subtitle, actions }) => (
  <div className="flex min-w-0 flex-col gap-3 border-b border-zinc-900/10 pb-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
    <div className="min-w-0 max-w-full flex-1">
      <h1 className="text-lg font-semibold tracking-tight text-zinc-900 [overflow-wrap:anywhere]">
        {title}
      </h1>
      {subtitle && (
        <p className="mt-0.5 text-xs text-zinc-600 [overflow-wrap:anywhere]">{subtitle}</p>
      )}
    </div>
    {actions && (
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:shrink-0">
        {actions}
      </div>
    )}
  </div>
);

export const Modal: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  children: React.ReactNode;
}> = ({ open, onClose, title, subtitle, maxWidth = 'max-w-xl', children }) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="absolute inset-0 bg-zinc-900/20 backdrop-blur-md"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={cn(
          'glass-modal relative z-10 flex max-h-[90vh] w-full min-w-0 flex-col overflow-hidden rounded-2xl border',
          maxWidth,
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-zinc-900/10 px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold text-zinc-900">{title}</h2>
            {subtitle && <p className="mt-0.5 break-words text-xs text-zinc-600">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="shrink-0 rounded-lg p-1 text-zinc-500 transition hover:bg-zinc-900/[0.06] hover:text-zinc-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/35"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-w-0 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
      </div>
    </div>
  );
};

export const ConfirmDialog: React.FC<{
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ open, title, description, confirmLabel = 'Confirm', danger, busy, onConfirm, onCancel }) => (
  <Modal open={open} onClose={onCancel} title={title} maxWidth="max-w-md">
    <p className="text-sm leading-relaxed text-zinc-700">{description}</p>
    <div className="mt-5 flex items-center justify-end gap-2">
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        className="rounded-lg border border-zinc-300/80 bg-white/75 px-3.5 py-2 text-xs font-medium text-zinc-700 shadow-sm transition hover:bg-white disabled:opacity-50"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={busy}
        className={cn(
          'inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium text-white shadow-sm transition disabled:opacity-50',
          danger
            ? 'bg-rose-600 hover:bg-rose-500'
            : 'bg-emerald-600 hover:bg-emerald-500',
        )}
      >
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {confirmLabel}
      </button>
    </div>
  </Modal>
);

export interface ToastMessage {
  id: string;
  tone: 'success' | 'error' | 'info' | 'warning';
  title: string;
  description?: string;
}

export const ToastContainer: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((t) => {
        const icon =
          t.tone === 'success' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
          ) : t.tone === 'error' ? (
            <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
          ) : t.tone === 'warning' ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
          ) : (
            <Info className="h-4 w-4 shrink-0 text-sky-600" />
          );
        const border =
          t.tone === 'success'
            ? 'border-emerald-500/35'
            : t.tone === 'error'
              ? 'border-rose-500/35'
              : t.tone === 'warning'
                ? 'border-amber-500/40'
                : 'border-sky-500/35';
        return (
          <div
            key={t.id}
            role="status"
            className={cn(
              'glass-modal flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5',
              border,
            )}
          >
            <div className="mt-0.5">{icon}</div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-zinc-900">{t.title}</div>
              {t.description && (
                <div className="mt-0.5 break-words text-[11px] text-zinc-600">{t.description}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
              className="rounded-md p-0.5 text-zinc-400 hover:bg-zinc-900/[0.06] hover:text-zinc-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
