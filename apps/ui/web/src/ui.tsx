// The JT Sync component library: Tailwind on native elements, semantic tokens from index.css (no component package).
// The custom listbox lives in Select.tsx.
import { AlertTriangle, ArrowLeft, ArrowLeftRight, Check, CheckCircle2, ChevronRight, CircleAlert, ExternalLink as ExternalIcon, Info, X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import type { Health, PairState } from '../../server/api-types.ts';
import { onLinkClick } from './router.ts';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
export { cx };

/** One content width for the top bar, the page and the sticky settings bar. */
export const CONTAINER = 'mx-auto w-full max-w-[90rem] px-4 sm:px-6 lg:px-8';
export const mono = 'font-mono text-xs';
export const hint = 'text-xs leading-5 text-fg-muted';

// ---- Status language: a solid dot (the signet's dot) and restrained pills --------------------------
export type Tone = 'green' | 'amber' | 'red' | 'slate' | 'blue';
const dotTones: Record<Tone, string> = {
  green: 'bg-emerald-500 ring-emerald-500/15', amber: 'bg-amber-500 ring-amber-500/20', red: 'bg-red-500 ring-red-500/15',
  slate: 'bg-slate-400 ring-slate-400/15 dark:bg-slate-500', blue: 'bg-brand ring-brand/15'
};
/** The signet's dot; `pulse` adds a calm halo while work is in progress (still under prefers-reduced-motion). */
export function StatusDot({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return <span aria-hidden className={cx('relative inline-block size-2 shrink-0 rounded-full ring-[3px]', dotTones[tone],
    pulse && 'after:absolute after:inset-0 after:rounded-full after:bg-inherit motion-safe:after:animate-halo', className)} />;
}

const badgeTones: Record<Tone, string> = {
  green: 'bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-300',
  amber: 'bg-amber-500/12 text-amber-800 dark:bg-amber-400/12 dark:text-amber-200',
  red: 'bg-red-500/10 text-red-700 dark:bg-red-400/12 dark:text-red-300',
  slate: 'bg-surface-muted text-fg-secondary',
  blue: 'bg-accent/10 text-accent-hover dark:text-link'
};
export function Badge({ tone = 'slate', icon: Icon, children, title, className }: { tone?: Tone; icon?: LucideIcon; children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cx('inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap tabular-nums', badgeTones[tone], className)}>
      {Icon && <Icon aria-hidden className="size-3.5 shrink-0" />}{children}
    </span>
  );
}

const healthMeta: Record<Health, { label: string; tone: Tone; hint: string }> = {
  active: { label: 'Active', tone: 'green', hint: 'Unit running, recent completed cycle' },
  paused: { label: 'Paused', tone: 'amber', hint: 'Writes paused (flow or global pause)' },
  stale: { label: 'Stale', tone: 'red', hint: 'No cycle within max(4 × poll interval, 4 min)' },
  stopped: { label: 'Stopped', tone: 'slate', hint: 'Service unit inactive' },
  error: { label: 'Error', tone: 'red', hint: 'Failed unit, failed last cycle, or unreadable configuration/state' },
  never_started: { label: 'Never started', tone: 'slate', hint: 'No state file yet' }
};
/** A dot and a word; the status is the colour of the dot, the text stays ink. */
export function StatusText({ tone, pulse, children, title, className }: { tone: Tone; pulse?: boolean; children: ReactNode; title?: string; className?: string }) {
  return <span title={title} className={cx('inline-flex items-center gap-2 text-label font-medium whitespace-nowrap text-fg', className)}><StatusDot tone={tone} pulse={pulse} />{children}</span>;
}
/** Flow health; `running` (a cycle in progress) pulses the dot. */
export function HealthBadge({ health, running }: { health: Health; running?: boolean }) {
  const meta = healthMeta[health];
  return <StatusText tone={meta.tone} pulse={running} title={running ? `${meta.hint} · cycle running` : meta.hint}>{meta.label}</StatusText>;
}
export const pairTone: Record<PairState, Tone> = { active: 'green', held: 'amber', suspended: 'slate' };

// ---- Surfaces ------------------------------------------------------------------------------------
const cardTones = { default: 'border-line', danger: 'border-red-200 dark:border-red-500/30', warning: 'border-amber-300/80 dark:border-amber-400/30' };
/** A card; `interactive` lifts it on hover. */
export function Card({ children, className, tone = 'default', interactive, role }: {
  children: ReactNode; className?: string; tone?: keyof typeof cardTones; interactive?: boolean; role?: string;
}) {
  return (
    <section role={role} className={cx('relative min-w-0 rounded-xl border bg-surface shadow-card', cardTones[tone],
      interactive && 'transition-[box-shadow,border-color] duration-150 hover:border-line-strong hover:shadow-card-hover', className)}>
      {children}
    </section>
  );
}
function Count({ children, tone = 'slate' }: { children: ReactNode; tone?: 'slate' | 'amber' | 'red' }) {
  return (
    <span className={cx('inline-grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-caption font-semibold tabular-nums', tone === 'amber'
      ? 'bg-amber-500/15 text-amber-800 dark:text-amber-200' : tone === 'red' ? 'bg-red-500/12 text-red-700 dark:text-red-300' : 'bg-surface-muted text-fg-secondary')}>{children}</span>
  );
}
/** A card's title row. An `<h2>` below the page's `<h1>`; `as="h3"` for cards grouped under their own `<h2>`. */
export function CardHeader({ title, aside, count, description, as: Heading = 'h2' }: { title: ReactNode; aside?: ReactNode; count?: number; description?: ReactNode; as?: 'h2' | 'h3' }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-subtle px-5 py-3.5">
      <div className="min-w-0">
        <Heading className="flex items-center gap-2 text-sm leading-6 font-semibold">{title}{count !== undefined && <Count>{count}</Count>}</Heading>
        {description && <p className={hint}>{description}</p>}
      </div>
      {aside}
    </header>
  );
}

export function PageHeader({ title, subtitle, actions, back }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <div className="space-y-3">
      {back && <BackLink to={back.to}>{back.label}</BackLink>}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 space-y-1">
          <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-display font-semibold tracking-[-0.02em]">{title}</h1>
          {subtitle && <p className="text-sm text-fg-muted">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}
function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <InternalLink to={to} className="group inline-flex items-center gap-1.5 text-label font-medium text-fg-muted transition-colors hover:text-fg">
      <ArrowLeft aria-hidden className="size-3.5 transition-transform group-hover:-translate-x-0.5" />{children}
    </InternalLink>
  );
}

export function ExternalLink({ href, children, className, quiet }: { href: string | null | undefined; children: ReactNode; className?: string; quiet?: boolean }) {
  if (!href) return <span className={className}>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={cx('group/link inline-flex items-center gap-1 font-medium transition-colors',
      quiet ? 'text-fg-secondary hover:text-link' : 'text-link hover:underline', className)}>
      {children}<ExternalIcon aria-hidden className="size-3 shrink-0 opacity-50 transition-opacity group-hover/link:opacity-90" />
    </a>
  );
}
export function InternalLink({ to, children, className, ...rest }: { to: string; children: ReactNode; className?: string; 'aria-current'?: 'page'; 'aria-label'?: string; title?: string }) {
  return <a href={to} onClick={event => onLinkClick(event, to)} className={className} {...rest}>{children}</a>;
}
export const textLink = 'font-medium text-link hover:underline';
/** The signature pair: Jira and Trello as one bridge, the sync arrow between them. */
export function SyncBridge({ jiraUrl, projectKey, trelloUrl, boardShortLink, size = 'sm', className }: {
  jiraUrl: string | null | undefined; projectKey: string; trelloUrl: string | null | undefined; boardShortLink: string; size?: ControlSize; className?: string;
}) {
  return (
    <span className={cx('inline-flex flex-wrap items-center gap-x-2 gap-y-1', size === 'md' ? 'text-sm' : 'text-label', className)}>
      <ExternalLink quiet href={jiraUrl}>Jira {projectKey}</ExternalLink>
      <ArrowLeftRight aria-label="synced with" role="img" className="size-3.5 shrink-0 text-fg-muted" />
      <ExternalLink quiet href={trelloUrl}>Trello {boardShortLink}</ExternalLink>
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx('animate-pulse rounded-xl bg-surface-muted', className)} />;
}
export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-5 py-8 text-center text-sm text-fg-muted">{children}</p>;
}

const noticeTones: Record<Tone, { box: string; icon: string }> = {
  green: { box: 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-400/20 dark:bg-emerald-400/[0.06]', icon: 'text-emerald-600 dark:text-emerald-400' },
  amber: { box: 'border-amber-200 bg-amber-50/80 dark:border-amber-400/20 dark:bg-amber-400/[0.06]', icon: 'text-amber-600 dark:text-amber-400' },
  red: { box: 'border-red-200 bg-red-50/80 dark:border-red-400/25 dark:bg-red-400/[0.07]', icon: 'text-red-600 dark:text-red-400' },
  slate: { box: 'border-line bg-surface-subtle', icon: 'text-fg-muted' },
  blue: { box: 'border-sky-200 bg-sky-50/70 dark:border-accent/25 dark:bg-accent/[0.07]', icon: 'text-accent' }
};
const noticeIcons: Record<Tone, LucideIcon> = { green: CheckCircle2, amber: AlertTriangle, red: CircleAlert, slate: Info, blue: Info };
export function Notice({ tone, icon, children, action }: { tone: Tone; icon?: LucideIcon; children: ReactNode; action?: ReactNode }) {
  const Icon = icon ?? noticeIcons[tone], t = noticeTones[tone];
  return (
    <div role={tone === 'red' ? 'alert' : 'status'} className={cx('flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm leading-5 text-fg', t.box)}>
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Icon aria-hidden className={cx('mt-0.5 size-4 shrink-0', t.icon)} />
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {action && <div className="-my-1 shrink-0">{action}</div>}
    </div>
  );
}

export function Stat({ label, value, hint: note }: { label: ReactNode; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-xs font-medium text-fg-muted">{label}</dt>
      <dd className="mt-1 truncate text-title font-semibold tracking-[-0.01em] tabular-nums">{value}</dd>
      {note && <dd className="truncate text-xs text-fg-muted">{note}</dd>}
    </div>
  );
}

/** Progressive disclosure on a native <details>: a rotating chevron, as a bordered card or inline. */
export function Disclosure({ summary, children, defaultOpen, variant = 'plain', warning, className }: {
  summary: ReactNode; children: ReactNode; defaultOpen?: boolean; variant?: 'plain' | 'card' | 'panel'; warning?: boolean; className?: string;
}) {
  return (
    <details open={defaultOpen} className={cx('group/disclosure', variant === 'card' && 'rounded-xl border bg-surface shadow-card', variant === 'panel' && 'rounded-lg border bg-surface',
      variant !== 'plain' && (warning ? 'border-amber-300 dark:border-amber-400/30' : 'border-line'), className)}>
      <summary className={cx('flex items-center gap-2 select-none', variant === 'plain'
        ? 'w-fit rounded-md text-sm font-medium text-fg-secondary transition-colors hover:text-fg'
        : cx('rounded-[inherit] transition-colors hover:bg-surface-subtle/70 group-open/disclosure:rounded-b-none', variant === 'card' ? 'px-5 py-3.5' : 'px-4 py-2.5 text-sm font-medium'))}>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-fg-muted transition-transform duration-150 group-open/disclosure:rotate-90" />
        {summary}
      </summary>
      <div className={cx(variant === 'plain' ? 'mt-3' : 'border-t border-line-subtle')}>{children}</div>
    </details>
  );
}

// ---- Buttons -------------------------------------------------------------------------------------
type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'danger-subtle' | 'ghost';
export type ControlSize = 'sm' | 'md';
const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'border-transparent bg-accent text-accent-contrast shadow-button-primary hover:not-disabled:bg-accent-hover active:not-disabled:brightness-95',
  secondary: 'border-line-strong bg-control text-fg shadow-button hover:not-disabled:border-line-hover hover:not-disabled:bg-control-hover active:not-disabled:bg-control-active',
  danger: 'border-transparent bg-red-600 text-white shadow-button-primary hover:not-disabled:bg-red-700 active:not-disabled:brightness-95',
  'danger-subtle': 'border-line-strong bg-control text-red-700 shadow-button hover:not-disabled:border-red-300 hover:not-disabled:bg-red-50 active:not-disabled:bg-red-100/70 dark:text-red-300 dark:hover:not-disabled:border-red-400/40 dark:hover:not-disabled:bg-red-400/10 dark:active:not-disabled:bg-red-400/15',
  ghost: 'border-transparent text-fg-secondary hover:not-disabled:bg-surface-muted hover:not-disabled:text-fg active:not-disabled:bg-control-active'
};
const buttonSizes: Record<ControlSize, { box: string; icon: string }> = {
  sm: { box: 'h-8 gap-1.5 px-2.5 text-label', icon: 'size-3.5' },
  md: { box: 'h-9 gap-2 px-3.5 text-sm', icon: 'size-4' }
};
const buttonClass = (variant: ButtonVariant = 'secondary', size: ControlSize = 'md') =>
  cx('inline-flex shrink-0 items-center justify-center rounded-lg border font-medium whitespace-nowrap transition-[background-color,border-color,color,box-shadow] duration-150 select-none disabled:opacity-50',
    buttonVariants[variant], buttonSizes[size].box);

type ButtonProps = { variant?: ButtonVariant; size?: ControlSize; icon?: LucideIcon; iconEnd?: LucideIcon; iconClassName?: string; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>;
/** `icon` leads the label; `iconEnd` trails it (forward navigation: "Next →"). */
export function Button({ variant = 'secondary', size = 'md', icon: Icon, iconEnd: IconEnd, iconClassName, children, className, ...props }: ButtonProps) {
  return (
    <button type="button" {...props} className={cx(buttonClass(variant, size), className)}>
      {Icon && <Icon aria-hidden className={cx(buttonSizes[size].icon, 'shrink-0', iconClassName)} />}{children}
      {IconEnd && <IconEnd aria-hidden className={cx(buttonSizes[size].icon, 'shrink-0')} />}
    </button>
  );
}
/** Navigation that looks like a Button. */
export function ButtonLink({ to, variant = 'secondary', size = 'md', icon: Icon, iconEnd: IconEnd, children, className }: { to: string; variant?: ButtonVariant; size?: ControlSize; icon?: LucideIcon; iconEnd?: LucideIcon; children: ReactNode; className?: string }) {
  return (
    <InternalLink to={to} className={cx(buttonClass(variant, size), className)}>
      {Icon && <Icon aria-hidden className={cx(buttonSizes[size].icon, 'shrink-0')} />}{children}
      {IconEnd && <IconEnd aria-hidden className={cx(buttonSizes[size].icon, 'shrink-0')} />}
    </InternalLink>
  );
}
/** An icon-only button: always labelled, the icon optically centred. */
export function IconButton({ icon: Icon, label, tone = 'default', size = 'md', className, iconClassName, ...props }: {
  icon: LucideIcon; label: string; tone?: 'default' | 'danger'; size?: ControlSize; iconClassName?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  return (
    <button type="button" aria-label={label} title={label} {...props}
      className={cx('inline-grid shrink-0 place-items-center rounded-lg align-middle text-fg-muted transition-colors duration-150 disabled:opacity-50', size === 'sm' ? 'size-8' : 'size-9',
        tone === 'danger' ? 'hover:not-disabled:bg-red-50 hover:not-disabled:text-red-600 dark:hover:not-disabled:bg-red-400/10 dark:hover:not-disabled:text-red-300'
          : 'hover:not-disabled:bg-surface-muted hover:not-disabled:text-fg active:not-disabled:bg-control-active', className)}>
      <Icon aria-hidden className={cx('size-4', iconClassName)} />
    </button>
  );
}

/** Navigation that looks like an IconButton: always labelled. `leave` loads the address from the server (sign-out) instead of routing in place. */
export function IconLink({ to, icon: Icon, label, size = 'md', className, leave }: { to: string; icon: LucideIcon; label: string; size?: ControlSize; className?: string; leave?: boolean }) {
  const look = cx('inline-grid shrink-0 place-items-center rounded-lg align-middle text-fg-muted transition-colors duration-150 hover:bg-surface-muted hover:text-fg active:bg-control-active', size === 'sm' ? 'size-8' : 'size-9', className);
  const icon = <Icon aria-hidden className="size-4" />;
  if (leave) return <a href={to} aria-label={label} title={label} className={look}>{icon}</a>;
  return <InternalLink to={to} aria-label={label} title={label} className={look}>{icon}</InternalLink>;
}
/** A chosen value as a pill; with `onRemove` it carries its own small remove button. */
export function Chip({ children, onRemove, removeLabel, className }: { children: ReactNode; onRemove?: () => void; removeLabel?: string; className?: string }) {
  return (
    <span className={cx('inline-flex h-7 items-center rounded-md border border-accent/30 bg-accent/10 text-xs font-medium whitespace-nowrap text-fg', onRemove ? 'pr-0.5 pl-2' : 'px-2', className)}>
      {children}
      {onRemove && (
        <button type="button" aria-label={removeLabel} title={removeLabel} onClick={onRemove}
          className="ml-1 inline-grid size-5 shrink-0 place-items-center rounded text-fg-muted transition-colors hover:bg-accent/15 hover:text-fg">
          <X aria-hidden className="size-3" />
        </button>)}
    </span>
  );
}

// ---- Form controls -------------------------------------------------------------------------------
/** Shared by Input and the Select trigger: same height, border and inset focus (no outward ring). */
export const fieldClass = cx('rounded-lg border border-line-strong bg-control text-fg shadow-field outline-none transition-[border-color,box-shadow] duration-150',
  'placeholder:text-fg-muted enabled:hover:border-line-hover',
  'focus:border-accent focus:ring-1 focus:ring-accent focus:ring-inset',
  'disabled:bg-surface-subtle disabled:text-fg-muted disabled:shadow-none',
  'aria-[invalid=true]:border-red-500 aria-[invalid=true]:focus:ring-red-500 dark:aria-[invalid=true]:border-red-400');
export const fieldSizes: Record<ControlSize, string> = { sm: 'h-8 px-2.5 text-label', md: 'h-9 px-3 text-sm' };

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> & { size?: ControlSize; mono?: boolean; invalid?: boolean; icon?: LucideIcon; ref?: Ref<HTMLInputElement> };
/** A text input; with `icon` (search) the icon sits inside and `className` sizes the wrapper. */
export function Input({ size = 'md', mono: isMono, invalid, icon: Icon, className, ...props }: InputProps) {
  const input = <input aria-invalid={invalid || undefined} {...props} className={cx('block min-w-0', fieldClass, fieldSizes[size], isMono && 'font-mono', Icon ? 'w-full pl-8.5' : className)} />;
  if (!Icon) return input;
  return (
    <span className={cx('relative block', className)}>
      <Icon aria-hidden className={cx('pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted', size === 'sm' ? 'size-3.5' : 'size-4')} />
      {input}
    </span>
  );
}

interface FieldProps { id: string; 'aria-describedby'?: string }
/** Label above the control (8 px), help or error below. The child receives the id that ties them together. */
export function FormField({ label, help, error, children, className }: { label: ReactNode; help?: ReactNode; error?: ReactNode; children: (field: FieldProps) => ReactNode; className?: string }) {
  const id = useId(), note = error ?? help;
  return (
    <div className={cx('min-w-0', className)}>
      <label htmlFor={id} className="mb-2 block text-sm leading-5 font-medium text-fg">{label}</label>
      {children({ id, 'aria-describedby': note ? `${id}-note` : undefined })}
      {note && <p id={`${id}-note`} className={cx('mt-1.5 text-xs leading-5', error ? 'text-red-600 dark:text-red-400' : 'text-fg-muted')}>{note}</p>}
    </div>
  );
}

/** A settings line: label and help top-aligned on the left, flush with the control on the right. */
export function SettingsRow({ title, help, htmlFor, children }: { title: string; help?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-2.5 px-5 py-4 sm:grid-cols-[16rem_minmax(0,1fr)]">
      <div className="min-w-0">
        {htmlFor ? <label htmlFor={htmlFor} className="block text-sm leading-5 font-medium">{title}</label> : <p className="text-sm leading-5 font-medium">{title}</p>}
        {help && <p className="mt-0.5 text-label text-fg-muted">{help}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
/** Aligns a multi-part control line (inputs, segmented buttons, badges) on one row. */
export function ControlLine({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2', className)}>{children}</div>;
}

export function Switch({ checked, onChange, disabled, children, id, 'aria-label': ariaLabel }: {
  checked: boolean; onChange: (value: boolean) => void; disabled?: boolean; children?: ReactNode; id?: string; 'aria-label'?: string;
}) {
  const control = (
    <button type="button" role="switch" id={id} aria-checked={checked} aria-label={ariaLabel} disabled={disabled} onClick={() => onChange(!checked)}
      className={cx('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 align-middle transition-colors duration-150 disabled:opacity-50',
        checked ? 'bg-accent' : 'bg-line-strong dark:bg-line-hover')}>
      <span aria-hidden className={cx('size-4 rounded-full bg-white shadow-[0_1px_2px_rgb(15_23_42/0.25)] transition-transform duration-150', checked && 'translate-x-4')} />
    </button>
  );
  if (!children) return control;
  return <label className="inline-flex items-center gap-2.5 text-sm">{control}<span className="min-w-0">{children}</span></label>;
}

type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange' | 'size'> & { onChange: (checked: boolean) => void; size?: ControlSize };
/** A native checkbox, drawn: keeps form semantics, keyboard and labels. */
export function Checkbox({ onChange, size = 'md', className, ...props }: CheckboxProps) {
  const box = size === 'sm' ? 'size-3.5 rounded-[4px]' : 'size-4 rounded-[5px]';
  return (
    <span className={cx('relative inline-grid shrink-0 place-items-center', box, className)}>
      <input type="checkbox" {...props} onChange={event => onChange(event.target.checked)}
        className={cx('peer appearance-none border border-line-strong bg-control shadow-button transition-colors checked:border-accent checked:bg-accent disabled:opacity-50', box)} />
      <Check aria-hidden strokeWidth={3} className={cx('pointer-events-none absolute text-accent-contrast opacity-0 peer-checked:opacity-100', size === 'sm' ? 'size-2.5' : 'size-3')} />
    </span>
  );
}
/** A checkbox with its label and an optional description below. */
export function CheckboxField({ label, description, className, ...props }: CheckboxProps & { label: ReactNode; description?: ReactNode }) {
  return (
    <label className={cx('flex items-start gap-3 text-sm', props.disabled && 'opacity-60', className)}>
      <Checkbox {...props} className="mt-0.5" />
      <span className="min-w-0 leading-5"><span className="font-medium">{label}</span>{description && <span className="block text-label text-fg-muted">{description}</span>}</span>
    </label>
  );
}

/** The recessed track and lifted thumb shared by Segmented and the top-bar section switcher. */
export const segmentTrack = 'inline-flex items-stretch rounded-lg border border-line/70 bg-surface-muted p-0.5';
export const segmentItem = (on: boolean) => cx('inline-flex items-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150',
  on ? 'bg-thumb text-fg shadow-thumb' : 'text-fg-muted hover:text-fg');
/** A segmented single choice (role radiogroup), 36 px tall like Input. */
export function Segmented<T extends string | number>({ value, options, onChange, disabled, 'aria-label': ariaLabel, size = 'md' }: {
  value: T; options: { value: T; label: ReactNode }[]; onChange: (value: T) => void; disabled?: boolean; 'aria-label': string; size?: ControlSize;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cx(segmentTrack, size === 'sm' ? 'h-8' : 'h-9')}>
      {options.map(o => {
        const on = o.value === value;
        return (
          <button key={String(o.value)} type="button" role="radio" aria-checked={on} disabled={disabled} onClick={() => onChange(o.value)}
            className={cx(segmentItem(on), 'px-3 disabled:opacity-60 disabled:hover:text-fg-muted', size === 'sm' ? 'text-label' : 'text-sm')}>
            {o.label}
          </button>);
      })}
    </div>
  );
}

/** Underlined section tabs (role tablist); the panel is rendered by the caller. */
export function TabBar<T extends string>({ label, tabs, selected, onSelect, idPrefix, controls }: {
  label: string; tabs: { id: T; label: string; icon?: LucideIcon; count?: number; countTone?: 'slate' | 'amber' | 'red' }[];
  selected: T; onSelect: (id: T) => void; idPrefix: string; controls: (id: T) => string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (index: number) => {
    const next = tabs[(index + tabs.length) % tabs.length];
    if (!next) return;
    onSelect(next.id);
    buttons.current[(index + tabs.length) % tabs.length]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="flex gap-6 overflow-x-auto border-b border-line">
      {tabs.map((t, i) => {
        const on = t.id === selected;
        return (
          <button key={t.id} ref={el => { buttons.current[i] = el; }} type="button" role="tab" id={`${idPrefix}-${t.id}`}
            tabIndex={on ? 0 : -1} aria-selected={on} aria-controls={controls(t.id)}
            onClick={event => { onSelect(t.id); event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }}
            onKeyDown={event => {
              if (event.key === 'ArrowRight') { event.preventDefault(); move(i + 1); }
              else if (event.key === 'ArrowLeft') { event.preventDefault(); move(i - 1); }
              else if (event.key === 'Home') { event.preventDefault(); move(0); }
              else if (event.key === 'End') { event.preventDefault(); move(tabs.length - 1); }
            }}
            className={cx('relative -mb-px flex h-11 shrink-0 items-center gap-2 border-b-2 text-sm font-medium whitespace-nowrap transition-colors focus-visible:ring-inset',
              on ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:border-line-strong hover:text-fg')}>
            {t.icon && <t.icon aria-hidden className={cx('size-4', on ? 'text-accent' : 'opacity-80')} />}{t.label}
            {t.count !== undefined && <Count tone={t.countTone}>{t.count}</Count>}
          </button>);
      })}
    </div>
  );
}

// ---- Dialogs -------------------------------------------------------------------------------------
/** The panel of every native modal <dialog>; add a width. */
export const dialogClass = cx('m-auto max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl border border-line bg-surface-raised p-0 text-fg shadow-popover',
  'backdrop:bg-slate-950/40 backdrop:backdrop-blur-[2px] dark:backdrop:bg-black/60');
export function DialogTitle({ id, children }: { id: string; children: ReactNode }) {
  return <h2 id={id} className="flex items-center gap-2 text-base leading-6 font-semibold">{children}</h2>;
}

/**
 * Confirmation in a native modal <dialog>: focus trap, Escape and the backdrop close it. With a reason field the
 * text (optional, at most 200 characters) is passed to onConfirm. Stays open with the error after a failed confirm.
 */
export function ConfirmDialog({ open, title, children, confirmLabel, variant = 'primary', reason, busy, error, onConfirm, onClose }: {
  open: boolean; title: string; children: ReactNode; confirmLabel: string; variant?: ButtonVariant;
  reason?: { label: string; placeholder?: string }; busy?: boolean; error?: string | null;
  onConfirm: (reason: string) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const [text, setText] = useState('');
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { setText(''); dialog.showModal(); }
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby={`${id}-title`} onClose={onClose} onCancel={event => { if (busy) event.preventDefault(); }}
      onClick={event => { if (event.target === ref.current && !busy) onClose(); }} className={cx(dialogClass, 'w-[min(32rem,calc(100vw-2rem))]')}>
      <form method="dialog" onSubmit={event => { event.preventDefault(); if (!busy) onConfirm(text.trim()); }}>
        <div className="space-y-4 px-6 pt-5 pb-5">
          <DialogTitle id={`${id}-title`}>{title}</DialogTitle>
          <div className="space-y-2 text-sm leading-6 text-fg-secondary">{children}</div>
          {reason && (
            <FormField label={reason.label}>
              {field => <Input {...field} autoFocus value={text} onChange={event => setText(event.target.value)} maxLength={200} placeholder={reason.placeholder} className="w-full" />}
            </FormField>
          )}
          {error && <Notice tone="red">{error}</Notice>}
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant={variant} disabled={busy}>{busy ? 'Working…' : confirmLabel}</Button>
        </DialogFooter>
      </form>
    </dialog>
  );
}
export function DialogFooter({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap justify-end gap-2 rounded-b-2xl border-t border-line-subtle bg-surface-subtle px-6 py-3.5">{children}</div>;
}
