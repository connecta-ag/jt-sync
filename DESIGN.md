---
name: JT Sync Control Plane
description: Modern macOS-grade operational control plane for bidirectional Jira ↔ Trello sync
colors:
  canvas-light: "#f5f5f7"
  surface-light: "#ffffff"
  surface-subtle-light: "#f8f9fb"
  surface-muted-light: "#ebedf2"
  surface-raised-light: "#ffffff"
  chrome-light: "#fbfbfd"
  control-light: "#ffffff"
  control-hover-light: "#f8f9fb"
  control-active-light: "#eef0f4"
  thumb-light: "#ffffff"
  border-subtle-light: "#e6e8ee"
  border-default-light: "#d9dde6"
  border-strong-light: "#c4cad6"
  border-hover-light: "#a9b1c0"
  fg-light: "#0f172a"
  fg-secondary-light: "#3f4c5e"
  fg-muted-light: "#556275"
  accent-light: "#0074b3"
  accent-hover-light: "#006399"
  link-light: "#0074b3"
  brand-light: "#0088cc"
  canvas-dark: "#0d1117"
  surface-dark: "#151b24"
  surface-subtle-dark: "#19202b"
  surface-muted-dark: "#212a38"
  surface-raised-dark: "#1a212c"
  chrome-dark: "#131922"
  control-dark: "#1c2430"
  control-hover-dark: "#222b38"
  control-active-dark: "#283242"
  thumb-dark: "#2e3848"
  border-subtle-dark: "#212936"
  border-default-dark: "#2b3545"
  border-strong-dark: "#3b475c"
  border-hover-dark: "#4d5a71"
  fg-dark: "#eef2f6"
  fg-secondary-dark: "#b0bac9"
  fg-muted-dark: "#8592a6"
  accent-dark: "#33a7e0"
  accent-hover-dark: "#56b7e8"
  accent-contrast-dark: "#0f172a"
  link-dark: "#4fb3e6"
  brand-dark: "#33a7e0"
typography:
  page-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: "2rem"
    letterSpacing: "-0.02em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: "1.5rem"
    letterSpacing: "-0.01em"
  card-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: "1.5rem"
    letterSpacing: "-0.011em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: "1.25rem"
  meta:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  caption:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: "1rem"
  mono:
    fontFamily: "'SF Mono', ui-monospace, Menlo, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  full: "9999px"
spacing:
  field-gap: "8px"
  card-pad: "20px"
  grid-gap: "20px"
  section-gap: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent-light}"
    textColor: "{colors.surface-light}"
    rounded: "{rounded.md}"
    height: "36px"
    padding: "0 14px"
  button-secondary:
    backgroundColor: "{colors.control-light}"
    textColor: "{colors.fg-light}"
    rounded: "{rounded.md}"
    height: "36px"
    padding: "0 14px"
---

# Design System — JT Sync Control Plane

Authoritative visual contract for `apps/ui/web/`. Brand assets: [assets/brand/jt-sync/README.md](assets/brand/jt-sync/README.md).

## Overview

- **Mode:** Operate (operational control plane).
- **Visual Direction:** Modern macOS desktop application craft (inspired by Apple Sequoia/Tahoe System Settings, Linear, Raycast, and Things). Calm, tactile, optically precise, with genuine figure-ground separation in light mode and rich layered graphite-ink depth in dark mode.
- **Signature Move:** Unified macOS window chrome (frosted translucent toolbar with a centered recessed segmented navigation control) paired with the signet-dot status language and clean `Jira ⇄ Trello` sync-bridge links—never nested cards, side-stripe borders, or SaaS badge soup.

## Colors

- **Light mode:** Neutral macOS window canvas (`#f5f5f7`) with crisp pure-white elevated surfaces (`#ffffff`), delicate micro-hairlines (`#d9dde6` / `#c4cad6`), and AA-verified ink (`#0f172a` primary, `#3f4c5e` secondary, `#556275` muted ≥ 5.2:1 on canvas and ≥ 6.1:1 on white).
- **Brand blue discipline:** `#0088cc` (brand signet dot & decorative focus accents) and `#0074b3` (primary button fill & links, ≥ 5.0:1 WCAG AA contrast with `#ffffff` text). In dark mode, `#33a7e0` with `#0f172a` contrast ink.
- **Dark mode:** Deep neutral-graphite ink (`#0d1117` canvas, `#151b24` cards, `#19202b` subtle surfaces, `#212a38` recessed wells) — deliberately composed, not inverted.
- **Semantic status:** Emerald (active/verified), amber (paused/held), red (stale/error/429), slate (stopped/neutral). Conveyed through a solid `8 px` signet dot + crisp ink text, never faint-bg + colored-border badge boxes.

## Typography

- Role ramp (tokens in `index.css` `@theme`): `text-display` 22/32 page title, `text-title` 15/24 card and metric values, `text-sm` 14 body and card titles, `text-label` 13/20 controls, status, help, `text-xs` 12 metadata, `text-caption` 11/16 counts and fingerprints. No literal `text-[…px]` sizes.
- Native macOS SF Pro stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text", ...`) with `SF Mono` for IDs, keys, fingerprints, and diffs—authentic macOS rendering with zero webfont layout shift.
- Strict semantic heading outline (`h1` page title → `h2` card/section headers → `h3` nested subsections only; zero skipped heading levels).
- `tabular-nums` on all metrics, counters, timestamps, and tables; `text-wrap: balance` on headings; `text-wrap: pretty` on body and help descriptions.

## Layout

- Shared `CONTAINER` (`max-w-[90rem]` / `1440 px`, `px-4 sm:px-6 lg:px-8`) across toolbar, `<main>`, and sticky action bars.
- Strict Gestalt proximity: `8 px` (`mb-2`) label-to-input inside `<FormField>`, `16–20 px` inside cards, `20 px` (`gap-5`) between cards, `24 px` (`space-y-6`) between page sections.
- No nested cards: replace boxes-inside-boxes with subtle hairline dividers (`border-t border-line-subtle`) and clean spacing (like macOS System Settings grouped lists).

## Elevation & Depth

- **Light mode:** Delicate multi-stop macOS surface elevation (`0 0.5px 1px rgb(15 23 42 / 0.04), 0 1px 2px rgb(15 23 42 / 0.04)`) with crisp hairline borders; interactive cards lift gently on hover without glowing rings.
- **Dark mode:** Cards, dialogs and popovers carry a `1 px` top-edge specular rim (`inset 0 1px 0 rgb(255 255 255 / 0.05–0.06)`) over a deep ambient shadow.
- **Shadow tokens:** `shadow-card`, `shadow-card-hover`, `shadow-popover`, `shadow-button` (push-button lip), `shadow-button-primary` (inset top highlight), `shadow-field` (recessed input), `shadow-thumb` (segmented thumb); each defined per theme in `index.css`.
- **Buttons:** Primary blue carries a crisp `1 px` inset top-edge highlight; secondary/outline buttons use `border-line-strong` + subtle bottom lip so their perceived height matches primary buttons pixel-for-pixel.
- **Chrome & popovers:** Translucent frosted top toolbar (`bg-chrome/82 backdrop-blur-xl backdrop-saturate-180`), solid opaque bottom-docked settings bar (`bg-chrome`, sitting outside `space-y-*` flow containers), `<Select>` menu `bg-surface-raised/95 backdrop-blur-xl` with an accent-filled active row as in macOS menus, and crisp floating `<Select>` / `<dialog>` menus with ambient shadow (`shadow-popover`).
- **Browser surfaces:** Styled thin scrollbars, themed `::selection` (brand blue 24 %), `caret-color`, `text-underline-offset: 2px`, and `prefers-reduced-motion` compliance (spinners exempt).
- **Motion:** One authored moment: the status dot's halo (`animate-halo`, 2.4 s ease-out) only while a cycle is `running`, `motion-safe` only.

## Shapes

- Consistent macOS corner hierarchy: `12–16 px` (`rounded-xl` / `rounded-2xl`) for cards, dialogs, and popovers; `8 px` (`rounded-lg`) for inputs, buttons, and segmented tracks; `6 px` (`rounded-md`) for segmented thumbs, badges, and menu options.
- Clean plain card perimeters—zero left accent stripes or tapered `border-l-*` borders.

## Components

- All shared primitives live in `apps/ui/web/src/ui.tsx` and `apps/ui/web/src/Select.tsx`:
  - `Button`, `ButtonLink`, `IconButton` (tactile press feedback, `border-line-strong` outlines, `align-middle`).
  - `Select` (top-layer `popover="manual"`, non-resetting scroll, macOS Safari trigger focus, scrollbar drag, capture-phase `Escape`, keyboard type-ahead).
  - `Input`, `FormField` (`mb-2` label gap, AA placeholder contrast), `SettingsRow` (flush top-aligned labels), `Switch`, `Checkbox`, `CheckboxField`.
  - `SyncBridge` (`Jira KEY ⇄ Trello board` link pair with the `ArrowLeftRight` sync arrow), `StatusDot` / `HealthBadge` `pulse`/`running` halo.
  - `segmentTrack` / `segmentItem` shared by `Segmented` and the top-bar section switcher.
  - `Segmented` (macOS recessed track + crisp elevated thumb), `TabBar` (`ring-inset` focus), `Card`, `CardHeader` (default `<h2>`), `Disclosure`, `Notice` (`items-center` action row + `items-start` text group), `StatusText` / `HealthBadge`, restrained `Badge`, `ConfirmDialog`.

## Do's and Don'ts

- **Do** fix visual issues in `index.css`, `ui.tsx`, or `Select.tsx` (class-level fixes).
- **Do** keep inputs on a crisp `1 px` inset accent border on focus (zero outward ring expansion) and `cursor: pointer` on every enabled control.
- **Do** verify both light and dark modes with `impeccable detect` (0 anti-patterns, 0 contrast warnings) and 0 CSP/console errors against `dist/ui/server.mjs`.
- **Don't** add raw `<select>`, nested cards, left card accent stripes, faint-bg bordered badge soup, skipped headings, `<style>` tags, or JSX `style={...}` attributes.
