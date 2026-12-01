// The one select of the app: a button (role combobox) and a listbox in the top layer (popover="manual"), so the menu
// is never clipped by overflow containers and stays above an open modal <dialog>. Focus stays on the trigger; the
// active option is announced through aria-activedescendant. Positioning writes CSSOM properties (el.style.top …),
// which a style-src 'self' policy allows (it blocks style attributes in markup, not the CSSOM).
import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cx, fieldClass, fieldSizes, type ControlSize } from './ui.tsx';

export interface SelectOption<V extends string | number> { value: V; label: string; disabled?: boolean }

const GAP = 4, MARGIN = 8, MAX_HEIGHT = 320;

export function Select<V extends string | number>({ value, options, onChange, id, disabled, placeholder = '(choose)', size = 'md', mono, invalid, className,
  'aria-label': ariaLabel, 'aria-describedby': describedBy }: {
  value: V; options: SelectOption<V>[]; onChange: (value: V) => void; id?: string; disabled?: boolean; placeholder?: string; size?: ControlSize;
  mono?: boolean; invalid?: boolean; className?: string; 'aria-label'?: string; 'aria-describedby'?: string;
}) {
  const auto = useId(), listId = `${auto}-list`;
  const trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const typed = useRef({ text: '', at: 0 });
  const selectedIndex = options.findIndex(o => o.value === value);
  const selected = options[selectedIndex];

  const enabled = (index: number) => !!options[index] && !options[index]!.disabled;
  const first = () => options.findIndex(o => !o.disabled);
  const last = () => { for (let i = options.length - 1; i >= 0; i--) if (!options[i]!.disabled) return i; return -1; };
  const step = (from: number, delta: 1 | -1) => {
    for (let i = from + delta; i >= 0 && i < options.length; i += delta) if (enabled(i)) return i;
    return enabled(from) ? from : -1;
  };

  const show = (index = enabled(selectedIndex) ? selectedIndex : first()) => {
    if (!disabled && options.length) {
      trigger.current?.focus({ preventScroll: true });
      setActive(index);
      setOpen(true);
    }
  };
  const hide = () => setOpen(false);
  const choose = (index: number) => {
    if (!enabled(index)) return;
    hide();
    if (options[index]!.value !== value) onChange(options[index]!.value);
  };

  // Top layer and position: measured after render, again on scroll and resize while open.
  useLayoutEffect(() => {
    const el = list.current, button = trigger.current;
    if (!el || !button) return;
    if (!open) { if (el.matches(':popover-open')) el.hidePopover(); return; }
    if (!el.matches(':popover-open')) el.showPopover();
    const place = () => {
      const r = button.getBoundingClientRect(), vh = window.innerHeight, vw = window.innerWidth;
      el.style.minWidth = `${r.width}px`;
      el.style.maxWidth = `${Math.max(r.width, Math.min(448, vw - 2 * MARGIN))}px`;
      const natural = Math.min(el.scrollHeight + 2, MAX_HEIGHT);
      const below = vh - r.bottom - GAP - MARGIN, above = r.top - GAP - MARGIN;
      const up = below < natural && above > below;
      const height = Math.max(0, Math.min(natural, up ? above : below));
      el.style.maxHeight = `${height}px`;
      el.style.top = `${up ? r.top - GAP - height : r.bottom + GAP}px`;
      el.style.left = `${Math.max(MARGIN, Math.min(r.left, vw - el.offsetWidth - MARGIN))}px`;
      el.dataset.side = up ? 'top' : 'bottom';
    };
    place();
    let raf = 0;
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; place(); }); };
    const onScroll = (event: Event) => { if (event.target !== el) schedule(); };
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', onScroll, true);
    return () => { if (raf) cancelAnimationFrame(raf); window.removeEventListener('resize', schedule); window.removeEventListener('scroll', onScroll, true); };
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    if (!options.length) { hide(); return; }
    if (active >= options.length || (active >= 0 && !enabled(active))) setActive(enabled(selectedIndex) ? selectedIndex : first());
  }, [open, options, active, selectedIndex]);
  useEffect(() => { if (open && active >= 0) list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, active]);
  useEffect(() => { if (disabled) hide(); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !list.current?.contains(target)) hide();
    };
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      hide();
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onEscape, true);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', onEscape, true); };
  }, [open]);

  /** Type-ahead: the next enabled option whose label starts with what was typed in the last 600 ms. */
  const typeAhead = (key: string) => {
    const now = Date.now(), t = typed.current;
    t.text = now - t.at > 600 ? key.toLowerCase() : t.text + key.toLowerCase();
    t.at = now;
    // One letter repeated ("mmm") cycles through the options starting with it, as a native select does.
    const query = [...t.text].every(c => c === t.text[0]) ? t.text[0]! : t.text;
    const start = open ? active : selectedIndex, n = options.length;
    const from = query.length === 1 ? start + 1 : Math.max(start, 0);
    for (let k = 0; k < n; k++) {
      const i = (from + k) % n;
      if (enabled(i) && options[i]!.label.toLowerCase().startsWith(query)) return i;
    }
    return -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const key = event.key, handled = () => { event.preventDefault(); event.stopPropagation(); };
    if (!open) {
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === ' ') { handled(); show(); }
      else if (key === 'Home') { handled(); show(first()); }
      else if (key === 'End') { handled(); show(last()); }
      else if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { const i = typeAhead(key); if (i >= 0) { handled(); show(i); } }
      return;
    }
    switch (key) {
      case 'ArrowDown': handled(); setActive(i => step(i, 1)); break;
      case 'ArrowUp': handled(); if (event.altKey) choose(active); else setActive(i => step(i, -1)); break;
      case 'Home': handled(); setActive(first()); break;
      case 'End': handled(); setActive(last()); break;
      case 'PageDown': handled(); setActive(i => { let j = i; for (let k = 0; k < 10; k++) j = step(j, 1); return j; }); break;
      case 'PageUp': handled(); setActive(i => { let j = i; for (let k = 0; k < 10; k++) j = step(j, -1); return j; }); break;
      case 'Enter': handled(); choose(active); break;
      case ' ':
        handled();
        if (Date.now() - typed.current.at < 600 && typed.current.text) { const i = typeAhead(' '); if (i >= 0) setActive(i); }
        else choose(active);
        break;
      case 'Escape': handled(); hide(); break;
      case 'Tab': hide(); break;
      default:
        if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { const i = typeAhead(key); if (i >= 0) { handled(); setActive(i); } }
    }
  };

  const optionId = (index: number) => `${auto}-opt-${index}`;
  return (
    <>
      <button ref={trigger} type="button" id={id} role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined} aria-label={ariaLabel} aria-describedby={describedBy} aria-invalid={invalid || undefined}
        disabled={disabled} onClick={() => (open ? hide() : show())} onKeyDown={onKeyDown}
        onBlur={event => { if (!list.current?.contains(event.relatedTarget as Node | null)) hide(); }}
        className={cx('relative inline-flex max-w-full min-w-0 items-center pr-9 text-left', fieldClass, fieldSizes[size], mono && 'font-mono', className)}>
        <span className="grid min-w-0 flex-1">
          <span className={cx('col-start-1 row-start-1 truncate', !selected && 'text-fg-muted')}>{selected?.label ?? placeholder}</span>
          {/* Sizes the trigger to the widest option, as a native select does. */}
          {options.length <= 200 && options.map((o, i) => <span key={i} aria-hidden className="invisible col-start-1 row-start-1 h-0 overflow-hidden whitespace-nowrap">{o.label}</span>)}
        </span>
        <ChevronDown aria-hidden className={cx('pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-fg-muted transition-transform duration-150', size === 'sm' ? 'size-3.5' : 'size-4', open && 'rotate-180')} />
      </button>
      <ul ref={list} id={listId} role="listbox" popover="manual" aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : id} tabIndex={-1}
        onBlur={event => { if (!trigger.current?.contains(event.relatedTarget as Node | null) && !list.current?.contains(event.relatedTarget as Node | null)) hide(); }}
        className={cx('fixed inset-auto m-0 overflow-y-auto overscroll-contain rounded-xl border border-line bg-surface-raised/95 p-1 text-fg shadow-popover outline-none backdrop-blur-xl backdrop-saturate-180',
          'transition-opacity duration-100 starting:open:opacity-0', size === 'sm' ? 'text-label' : 'text-sm', mono && 'font-mono')}>
        {options.map((o, i) => {
          const isSelected = i === selectedIndex, isActive = i === active;
          return (
            <li key={`${String(o.value)}-${i}`} id={optionId(i)} data-index={i} role="option" aria-selected={isSelected} aria-disabled={o.disabled || undefined}
              onMouseDown={event => event.preventDefault()} onClick={() => choose(i)} onMouseMove={() => { if (!o.disabled && active !== i) setActive(i); }}
              className={cx('relative flex min-h-8 items-center rounded-md py-1.5 pr-8 pl-2.5 leading-5 break-words select-none', isActive && !o.disabled && 'bg-accent text-accent-contrast',
                isSelected && 'font-medium', o.disabled && 'text-fg-muted opacity-60')}>
              {o.label}
              {isSelected && <Check aria-hidden className={cx('absolute top-1/2 right-2 size-4 -translate-y-1/2', isActive && !o.disabled ? 'text-accent-contrast' : 'text-accent')} />}
            </li>);
        })}
      </ul>
    </>
  );
}
