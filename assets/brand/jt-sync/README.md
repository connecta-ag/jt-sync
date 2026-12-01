# JT Sync logo set

The soft diamond holds a two-part loop around a blue dot. Lettering is Jost with a custom J that sits on the baseline, and a blue dot between JT and SYNC that repeats the dot of the mark.

- `logo.svg` / `logo-dark.svg`: horizontal logo, the default. For light and dark backgrounds.
- `logo-stacked.svg` / `logo-stacked-dark.svg`: mark above the wordmark, for login, splash and other centred, square-ish spaces.
- `mark.svg` / `mark-dark.svg`: the symbol alone, transparent.
- `signet.svg`: the favicon and app icon. A solid soft diamond with its own fill, readable at 16 px on light and dark browser chrome.

Colours: ink `#0F172A`, blue `#0088CC`; on dark backgrounds white and `#33A7E0`.

All files are self-contained vector SVG: lettering is converted to paths, with no fonts, scripts or external resources. Each has an accessible title and description.

The web UI ([apps/ui/web/](../../../apps/ui/web/)) imports `signet.svg` (favicon), `logo.svg` and `logo-dark.svg` (top bar) from this folder; the build fingerprints them.
