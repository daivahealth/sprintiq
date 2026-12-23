import { useId, type ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import { initials } from './presentation';

/**
 * Section heading for the Sprint Health board: the title on the left and,
 * on the right, a quiet "echo" saying what the section is counting — the
 * scope a reader would otherwise have to infer from the numbers.
 */
export function SectionTitle({
  title,
  echo,
  className,
}: {
  title: string;
  echo?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1',
        className,
      )}
    >
      <h3 className="text-sm font-semibold text-fg-muted">{title}</h3>
      {echo && <span className="text-xs text-fg-faint">{echo}</span>}
    </div>
  );
}

/**
 * The board's container, as in the "Team & Code Activity" mockup: a flat,
 * bordered, rounded panel on the surface token — no gradient, no shadow.
 * Every block of content on the board sits in one (filters, check-in grid,
 * contributor table, quality cards, RC cards).
 */
export function Panel({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'rounded-xl border border-border bg-surface px-5 py-4',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A flat metric tile (the mockup's `.metric-card`): figure, label, and an
 * optional quieter sub-line. Replaced the metallic `MetalStat` on this board
 * (2026-11-12).
 *
 * With `help`, the label is a hover/focus target that explains itself. The
 * tooltip is as wide as the tile and opens below it, so it cannot run off the
 * side of the screen or, for tiles near the top of the board, off the top.
 */
export function Tile({
  label,
  value,
  hint,
  help,
  valueClassName,
}: {
  label: string;
  value: string | number;
  hint?: string;
  /** What the label means, for terms a reader could take two ways. */
  help?: string;
  /** Tone override for the figure, e.g. `text-warning-fg` when it needs attention. */
  valueClassName?: string;
}) {
  const helpId = useId();
  return (
    <div className="relative rounded-xl border border-border bg-surface px-4 py-3.5">
      <div
        className={cn(
          'text-2xl font-bold tracking-[-0.02em] tabular-nums text-fg',
          valueClassName,
        )}
      >
        {value}
      </div>
      <div className="mt-0.5 text-[12.5px] text-fg-muted">
        {help ? (
          <span className="group/help">
            <span
              tabIndex={0}
              aria-describedby={helpId}
              className="cursor-help underline decoration-dotted underline-offset-2"
            >
              {label}
            </span>
            <span
              id={helpId}
              role="tooltip"
              className="pointer-events-none absolute inset-x-0 top-full z-20 mt-2 -translate-y-1 rounded border border-border bg-popover px-2.5 py-1.5 text-xs text-fg-secondary opacity-0 transition duration-150 group-focus-within/help:translate-y-0 group-focus-within/help:opacity-100 group-hover/help:translate-y-0 group-hover/help:opacity-100"
            >
              {help}
            </span>
          </span>
        ) : (
          label
        )}
      </div>
      {hint && <div className="mt-1.5 text-[11px] text-fg-faint">{hint}</div>}
    </div>
  );
}

/** Initials avatar + display name, as a table cell's content. */
export function DevName({ name }: { name: string }) {
  return (
    <span className="flex items-center gap-2.5 font-semibold text-fg-secondary">
      <span
        aria-hidden
        className="flex h-6 w-6 flex-none items-center justify-center rounded-full bg-gradient-to-br from-chart-3 to-chart-6 text-[10.5px] font-bold text-surface"
      >
        {initials(name)}
      </span>
      <span className="truncate">{name}</span>
    </span>
  );
}
