import React, { useEffect, useRef, useState } from 'react';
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
import { effectOf } from '../../shared/requests';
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
      bg: 'bg-[#FFFFFF] text-[#1C1D1F] border-[#E4E7EC]',
      dot: 'bg-[#16A34A]',
      label: 'healthy',
    },
    healed: {
      bg: 'bg-[#EDF2FF] text-[#2458B3] border-[#386BE5]/25',
      dot: 'bg-[#386BE5]',
      label: 'healed',
    },
    degraded: {
      bg: 'bg-[#FFFBEB] text-[#92400E] border-[#F59E0B]/35',
      dot: 'bg-[#D97706]',
      label: 'degraded',
    },
    broken: {
      bg: 'bg-[#FFF1F2] text-[#9F1239] border-[#F43F5E]/35',
      dot: 'bg-[#DC2626]',
      label: 'broken',
    },
    discovering: {
      bg: 'bg-[#EDF2FF] text-[#2458B3] border-[#386BE5]/25',
      dot: 'bg-[#386BE5] animate-pulse',
      label: 'discovering',
    },
    unknown: {
      bg: 'bg-[#FAFAFB] text-[#707781] border-[#E4E7EC]',
      dot: 'bg-[#949BA5]',
      label: 'unknown',
    },
  };
  const cfg = styles[status] ?? styles.unknown;

  if (compact) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.06em]',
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
        'inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-[0.05em]',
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
      <span className="inline-flex items-center gap-1 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-2 py-0.5 font-mono text-[11px] font-medium text-[#1C1D1F]">
        <ShieldCheck className="h-3 w-3 text-[#16A34A]" />
        {short ? 'Tier 1' : 'Tier 1 Fallback'}
      </span>
    );
  }
  if (tier === 2) {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B]/35 bg-[#FFFBEB] px-2 py-0.5 font-mono text-[11px] font-medium text-[#92400E]">
        <Wrench className="h-3 w-3" />
        {short ? 'Tier 2' : 'Tier 2 Deterministic'}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded border border-[#386BE5]/30 bg-[#EDF2FF] px-2 py-0.5 font-mono text-[11px] font-medium text-[#2458B3]">
      <Sparkles className="h-3 w-3" />
      {short ? 'Tier 3' : 'Tier 3 LLM'}
    </span>
  );
};

export const CanaryBadge: React.FC<{ passed: boolean }> = ({ passed }) =>
  passed ? (
    <span className="inline-flex items-center gap-1 rounded border border-[#16A34A]/30 bg-[#F0FDF4] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#166534]">
      <ShieldCheck className="h-3 w-3 shrink-0" />
      Canary Verified
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded border border-[#DC2626]/30 bg-[#FFF1F2] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#9F1239]">
      <ShieldAlert className="h-3 w-3 shrink-0" />
      Canary Rejected
    </span>
  );

export const ToolModeBadges: React.FC<{
  tool: Pick<ToolSpec, 'sourceMode' | 'method' | 'isGraphql' | 'kind' | 'effect'>;
}> = ({ tool }) => (
  <>
    {effectOf(tool) === 'changes' && (
      <span className="inline-flex items-center rounded border border-[#F59E0B]/35 bg-[#FFFBEB] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#92400E]">
        Changes
      </span>
    )}
    {tool.sourceMode === 'json_api' && (
      <span className="inline-flex items-center gap-1 rounded border border-[#386BE5]/30 bg-[#EDF2FF] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#2458B3]">
        <Zap className="h-2.5 w-2.5 shrink-0" />
        Direct JSON API
      </span>
    )}
    {tool.isGraphql && (
      <span className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-[#FAFAFB] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#1C1D1F]">
        <Braces className="h-2.5 w-2.5 shrink-0 text-[#386BE5]" />
        GraphQL
      </span>
    )}
    {tool.method === 'POST' && !tool.isGraphql && (
      <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B]/35 bg-[#FFFBEB] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#92400E]">
        <Send className="h-2.5 w-2.5 shrink-0" />
        POST API
      </span>
    )}
    {tool.kind === 'action' && (
      <span className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-[#F3F4F5] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#1C1D1F]">
        <MousePointerClick className="h-2.5 w-2.5 shrink-0 text-[#386BE5]" />
        Action Macro
      </span>
    )}
  </>
);

export const ValueTypeBadge: React.FC<{ type: ValueType }> = ({ type }) => {
  const colorMap: Record<ValueType, string> = {
    text: 'bg-[#FAFAFB] text-[#505967] border-[#E4E7EC]',
    price: 'bg-[#F0FDF4] text-[#166534] border-[#16A34A]/25',
    currency: 'bg-[#F0FDF4] text-[#166534] border-[#16A34A]/25',
    url: 'bg-[#EDF2FF] text-[#2458B3] border-[#386BE5]/25',
    image: 'bg-[#F3F4F5] text-[#1C1D1F] border-[#CAD0D9]',
    email: 'bg-[#EDF2FF] text-[#2458B3] border-[#386BE5]/25',
    date: 'bg-[#FFFBEB] text-[#92400E] border-[#F59E0B]/30',
    number: 'bg-[#FAFAFB] text-[#1C1D1F] border-[#CAD0D9]',
    boolean: 'bg-[#FAFAFB] text-[#505967] border-[#CAD0D9]',
  };
  return (
    <span
      className={cn(
        'inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.06em]',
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
        'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded border border-[#CAD0D9] bg-[#FFFFFF] font-mono text-[#1C1D1F] transition hover:border-[#505967] hover:bg-[#FAFAFB] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30',
        size === 'xs' ? 'px-2 py-1 text-[10px] uppercase tracking-[0.04em]' : 'px-2.5 py-1.5 text-[11px] uppercase tracking-[0.04em]',
        className,
      )}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 shrink-0 text-[#16A34A]" />
          <span className="truncate text-[#166534]">Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5 shrink-0 text-[#707781]" />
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
    className="flex items-start gap-3 rounded border border-[#F43F5E]/35 bg-[#FFF1F2] px-4 py-3 text-sm text-[#9F1239]"
  >
    <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#DC2626]" />
    <div className="min-w-0 flex-1">
      <div className="font-medium text-[#881337]">{title}</div>
      <div className="mt-0.5 break-words text-xs text-[#9F1239]">{message}</div>
    </div>
    {onDismiss && (
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss error"
        className="rounded p-0.5 text-[#9F1239]/70 transition hover:bg-[#F43F5E]/15 hover:text-[#881337]"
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
  <div className="flex flex-col items-center justify-center rounded border border-dashed border-[#CAD0D9] bg-[#FAFAFB] px-6 py-14 text-center">
    <div className="mb-3 flex h-11 w-11 items-center justify-center rounded border border-[#E4E7EC] bg-[#FFFFFF] text-[#505967]">
      {icon}
    </div>
    <h3 className="text-sm font-medium text-[#1C1D1F]">{title}</h3>
    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#707781]">{description}</p>
    {action && <div className="mt-5">{action}</div>}
  </div>
);

export const SectionHeader: React.FC<{
  title: string;
  subtitle?: string;
  eyebrow?: string;
  actions?: React.ReactNode;
}> = ({ title, subtitle, eyebrow, actions }) => (
  <div className="flex min-w-0 flex-col gap-3 border-b border-[#E4E7EC] pb-4 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
    <div className="min-w-0 max-w-full flex-1">
      {eyebrow && <div className="eyebrow-mono mb-1">{eyebrow}</div>}
      <h1 className="text-2xl font-normal tracking-[-0.035em] text-[#1C1D1F] [overflow-wrap:anywhere]">
        {title}
      </h1>
      {subtitle && (
        <p className="mt-1 font-mono text-[11.5px] text-[#707781] [overflow-wrap:anywhere]">
          {subtitle}
        </p>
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
        className="absolute inset-0 bg-[#1C1D1F]/35"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={cn(
          'relative z-10 flex max-h-[90vh] w-full min-w-0 flex-col overflow-hidden rounded-lg border border-[#CAD0D9] bg-[#FFFFFF] shadow-xl shadow-slate-900/12',
          maxWidth,
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#E4E7EC] bg-[#FAFAFB] px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="min-w-0">
            <h2 className="break-words text-base font-medium tracking-[-0.02em] text-[#1C1D1F]">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 break-words text-xs text-[#707781]">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="shrink-0 rounded p-1 text-[#707781] transition hover:bg-[#EEEFF1] hover:text-[#1C1D1F] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30"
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
}> = ({ open, title, description, confirmLabel = 'Confirm', danger, busy, onConfirm, onCancel }) => {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open]);

  return (
    <Modal open={open} onClose={onCancel} title={title} maxWidth="max-w-md">
      <p className="text-sm leading-relaxed text-[#505967]">{description}</p>
      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-3.5 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.04em] text-[#1C1D1F] transition hover:border-[#505967] hover:bg-[#FAFAFB] disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={cn(
            'inline-flex items-center gap-1.5 rounded px-3.5 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.04em] text-[#FFFFFF] transition disabled:opacity-50',
            danger
              ? 'bg-[#DC2626] hover:bg-[#B91C1C]'
              : 'bg-[#1F2125] hover:bg-[#111315]',
          )}
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
};

export interface ToastMessage {
  id: string;
  tone: 'success' | 'error' | 'info' | 'warning';
  title: string;
  description?: string;
  action?: { label: string; onClick: () => void };
  requestId?: string;
}

export const ToastContainer: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div
      id="notices"
      className="fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map((t) => {
        const icon =
          t.tone === 'success' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[#16A34A]" />
          ) : t.tone === 'error' ? (
            <XCircle className="h-4 w-4 shrink-0 text-[#DC2626]" />
          ) : t.tone === 'warning' ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-[#D97706]" />
          ) : (
            <Info className="h-4 w-4 shrink-0 text-[#386BE5]" />
          );
        const border =
          t.tone === 'success'
            ? 'border-[#16A34A]/35'
            : t.tone === 'error'
              ? 'border-[#DC2626]/35'
              : t.tone === 'warning'
                ? 'border-[#D97706]/40'
                : 'border-[#386BE5]/35';
        return (
          <div
            key={t.id}
            role="status"
            className={cn(
              'flex items-start gap-2.5 rounded border bg-[#FFFFFF] px-3.5 py-2.5 shadow-lg shadow-slate-900/10',
              border,
            )}
          >
            <div className="mt-0.5">{icon}</div>
            <div className="min-w-0 flex-1">
              <div className="break-words text-xs font-medium text-[#1C1D1F]">{t.title}</div>
              {t.description && (
                <div className="mt-0.5 break-words text-[11px] text-[#707781]">{t.description}</div>
              )}
              {t.action && (
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick();
                    onDismiss(t.id);
                  }}
                  className="mt-1.5 rounded text-[11px] font-medium text-[#2458B3] hover:underline focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30"
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
              className="rounded p-0.5 text-[#949BA5] hover:bg-[#F3F4F5] hover:text-[#1C1D1F]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
