# Brand: Ghost

> Status: chosen by the owner, 2026-10-30; renamed and recolored by the owner, 2026-12-04. Covers the Phase 3 app and its agent; nothing in Phase 1–2 depends on it. Since 2026-12-11 (owner) the public landing page at `globalhost.ai` (`packages/site`) uses it too.

## Name

**Ghost** is the app and the chat agent the owner talks to: the home-screen name, the page title, the header and every sentence the app shows. (It was "G.Host" until 2026-12-04; older docs and code comments may still say so.) The factory itself, the repo, the CLI, package names and domains stay `globalhost`, and the app stays at `app.globalhost.ai`. The GitHub App identity (`globalhost-ai`) is the factory's bot and doesn't change.

On the landing page the mark, palette, type and Avoid list below all apply, but the wordmark is the word "globalhost", which folds to "ghost" a beat after the page loads ("lobal" closes up; owner, 2026-12-11) and opens again when pointed at. The page is about the product, and introduces Ghost as the agent you talk to. The name it explains is the counterpart to `localhost` (development moving to the cloud).

## Mark

A draped bedsheet ghost: a round head, sides that flare out as they fall, a soft uneven hem, and two matching eyes.

| File | Use |
|---|---|
| `brand/g-host-mark.svg` | The mark on its own, ink on transparent. Eyes are holes, so it works on any ground. The app's header shows it, with a linen copy made at build time for dark mode. |
| `brand/g-host-icon.svg` | App icon: a linen ghost on a pine rounded square. The PWA's manifest icons (192, 512, maskable, apple-touch 180) are rendered from this at build time (`packages/app/scripts/build-assets.mjs`); the maskable and apple-touch ones from a full-bleed copy (corners not rounded, since the OS masks them), the ghost already inside the maskable safe zone. |
| `brand/favicon.svg` | Browser tab. Slightly larger eyes for 16 px, and it switches to linen in dark mode. The app also ships 32 px PNGs of it (ink and paper, picked by color scheme) and a `favicon.ico`, rendered at build time. |
| `brand/g-host-mark-glance.svg` | Alternate kept for later: the same ghost glancing to the side, for an "agent is looking at something" state. Not in use. |

**Keep it draped.** A flat-sided body with even, regular scallops is the arcade (Pac-Man) ghost, and a rounded blob with oval eyes is close to other software marks. Edits to the mark shouldn't drift toward either.

Don't redraw the mark freehand. Change the SVGs, and re-render the icons from them.

## Color: linen and pine

The owner, 2026-12-04: no blue or purple; a deep green and cream palette, calm, warm and premium. Light mode is a linen ground with pine ink and accents; dark mode is a forest-night ground with linen text. Every text pairing below meets WCAG AA (4.5:1) on its ground; `faint` is for rules and decoration only, never text.

| Token | Light | Dark | Use |
|---|---|---|---|
| ground | `#F4EFE4` linen | `#0F1B16` forest night | Page and sheet ground; `theme-color` |
| surface | `#FBF8F1` | `#17251E` | Lists, cards, the composer |
| sunk | `#EBE4D4` | `#1F3028` | The owner's message blocks, the selected scope, file chips |
| text | `#17261F` (mark ink `#16261F`) | `#EFE8D6` (mark linen `#F1EAD8`) | Body text, the mark |
| muted | `#56645B` | `#A9B4A8` | Secondary text |
| primary | `#1F4A3A` pine | `#E9E1CB` | Primary buttons, send, the inbox count; text on it `#F7F3EA` / `#13241C` |
| accent text | `#1F5C45` | `#A9D1B6` sage | Links and text buttons |
| warn | `#9A3A1C` | `#F0A47E` | Errors and warnings only (it isn't an accent) |
| icon | `#1F4A3A` ground, `#F4EFE4` ghost | | App icon, manifest `theme_color`/`background_color` are forest night `#0F1B16` |

## Type and wordmark

The app loads no fonts (its CSP allows none). Body and controls are the system sans (SF on iPhone). Display type, used sparingly (the wordmark, sheet titles, the chat's greeting), is the system serif (`ui-serif`: New York on iPhone, then Iowan Old Style, Charter, Georgia).

"Ghost" is set in the display serif, semibold, slightly tight (−0.01em), with the mark to its left at about the cap height plus a third.

## Avoid

The owner, 2026-12-04, on the G.Host app: these read as AI-generated. Use spacing, type size and weight, and a plain section heading for emphasis instead.

- Side stripes: a colored left border or inset bar on a list, card or block to mark it as important or different.
- A pill or badge on every status. A status is a few words in its tone's color; a count is a plain number next to its heading.
- Tinted cards and gradient washes used as decoration, and the same rounded card around every piece of content.
- All-caps eyebrow labels over headings, and `→` appended to links and buttons.
