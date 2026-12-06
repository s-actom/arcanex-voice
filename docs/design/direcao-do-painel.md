<a name="direção-visual-do-painel"></a>

# Panel visual design

Use this guide when adding or changing a panel screen. Open an issue if the guide and the
implementation disagree. See the [Arcanex Voice brand guide](../../brand/README.md) for the name,
symbol, and logo.

<a name="a-direção-em-uma-frase"></a>

## Visual direction

The panel uses a neutral base and reserves copper for activity and primary actions. The original
foundation records the relationship to DeskcommCRM in its [design decisions](../specs/2026-11-10-fundacao-design.md).

<a name="do-que-ela-é-feita"></a>

## Design elements

| Element | Implementation | Use |
|---|---|---|
| Color | [`apps/panel/src/design/tokens.css`](../../apps/panel/src/design/tokens.css) | Use `--dv-*` tokens with `light-dark()`. The theme follows the system unless `data-theme` on `<html>` overrides it. Token sets cover surfaces (`bg`, `surface`, `sunken`, `line`), text (`text`, `muted`), accents, and states (`ok`, `warn`, `fail`, with `-soft` backgrounds) |
| Tailwind mapping | [`apps/panel/src/app/globals.css`](../../apps/panel/src/app/globals.css) | `--color-*: initial` removes the default palette. Use token-based classes such as `bg-surface`, `text-ink`, `text-muted`, `border-line`, and `bg-accent` |
| Interface text | [`apps/panel/src/app/fonts/`](../../apps/panel/src/app/fonts/) | Atkinson Hyperlegible at 400 and 700, with italic variants |
| Data | The font directory and `.data` in `globals.css` | IBM Plex Mono with fixed-width digits for durations, costs, phone numbers, and times |
| Spacing, radii, shadow, motion | `tokens.css` | Space on a 4 px grid. Use `xs` radii for inputs and buttons, `sm` for notices, and `md` for panels. Use shadows for floating elements such as the menu, switch handle, and hovered live-call card. Motion lasts 120, 200, or 320 ms |
| Icons | `@phosphor-icons/react` | `duotone` for navigation, notices, and states. `bold` for icons inside buttons and arrows |
| Components | [`apps/panel/src/ui/kit.tsx`](../../apps/panel/src/ui/kit.tsx) | `Button` (primary, secondary, discreet, destructive), `Field`, `TextInput`, `TextArea`, `Select`, `Switch`, `Badge`, `Panel`, `PageHeader`, `Notice`, `EmptyState`, `Skeleton` |
| Timeline | [`apps/panel/src/ui/timeline.tsx`](../../apps/panel/src/ui/timeline.tsx) and `.thread` in `globals.css` | Events follow a line. On wide screens, caller and agent speech appear on opposite sides. On mobile the line sits at the edge |

<a name="onde-o-cobre-aparece"></a>

### Where to use copper

- **Live calls:** card border, elapsed time, pulsing dot, end of the timeline, and agent speech bars.
- **Items waiting for action:** pending approval cards, the top banner, menu counts, unread
  notifications, and a newly created invitation link.
- **Primary actions:** primary button, active switch, focused field, and focus outline.
- **Brand symbol:** beside the product name in the header and on sign-in and invitation screens.

Use a neutral palette elsewhere.

<a name="contraste"></a>

### Contrast

On November 12, 2026, the project calculated WCAG contrast from `tokens.css`. Primary and
secondary text on the three surfaces, text on the accent, and each state on its background
ranged from 4.6:1 to 16.9:1 in both themes. All tested pairs exceeded 4.5:1. Check any new token
manually. The repository checks do not recalculate these ratios.

<a name="o-que-é-proibido-e-por-quê"></a>

## Rules for new screens

| Rule | Reason | Enforcement |
|---|---|---|
| Use tokens in `tokens.css` and map them in `globals.css` for new colors | Literals such as `#fff`, `rgb(`, `hsl(`, and `oklch(` in panel `.ts` and `.tsx` files bypass theme support | [`panel-colors-come-from-tokens`](../../fences/panel-colors-come-from-tokens.test.ts) |
| Use the panel's palette | Tailwind's default palette has no theme support and its classes produce no style | `--color-*: initial` in `globals.css` |
| Vendor fonts in the repository | External services can be unreachable during panel builds and expose client font requests | [`fonts-are-vendored`](../../fences/fonts-are-vendored.test.ts) |
| Keep the two existing font families | The interface and data fonts already cover the panel | Review |
| Use copper for the roles listed above | Copper should identify a live call, pending action, or focused control | Review |
| Give shadows to elements that float | Shadows indicate layer order. The panel derives them from neutral text color | Review |
| Support reduced motion and keep status visible when animation stops | `prefers-reduced-motion` stops animation. Copper bars and an open ring still identify live states | Review |
| Put interface text in dictionaries | Every string needs English, Brazilian Portuguese, and Spanish | [`ui-text-lives-in-dictionaries`](../../fences/ui-text-lives-in-dictionaries.test.ts) |
| Use approved brand files | Use the supplied wordmark and symbol | [Brand guide](../../brand/README.md) |

The WhatsApp QR code is the sole fixed-color exception. Its `--dv-qr-surface` and `--dv-qr-ink`
tokens use the same values in both themes so the camera gets a scannable contrast.

<a name="o-que-ainda-não-segue-a-direção"></a>

## Foundation observations

- On November 12, 2026, check 4.9 recorded that the header used a `Waveform` icon and the browser
  had no panel favicon. The brand files and deployment may have changed since that check.
- The font scale still appears as explicit values such as `text-[0.87rem]`, `text-[1.07rem]`, and
  `text-[1.75rem]` in the historical record rather than named tokens.

<a name="validação-do-dono"></a>

## Original design decision

The original project owner validated the panel direction on November 12, 2026. The section below
preserves the decision request. See [Governance](../../GOVERNANCE.md) for the current process.

<a name="decisão-a-direção-visual-do-painel-como-está-escrita-neste-documento-vale-como-a-direção-do-projeto"></a>

### Decision: approve the panel direction in this document?

**Decision maker:** original project owner

**Work waiting:** nothing. This closes item 4.7 of the November 12 compliance check and tells
contributors how to propose a change.

<a name="opções"></a>

#### Options

- **A.** Approve the direction as written. No implementation work. The owner endorses the review rules.
- **B.** Approve with changes. Rework tokens and affected screens, then check contrast again.
- **C.** Decline. Screen PRs can reopen the question without a shared design decision.

<a name="recomendação"></a>

#### Recommendation

A. The design already appeared across the panel, met calculated contrast in both themes, and
followed the design chosen at the foundation stage. Changing it would require rework without a
measured problem to address.

<a name="se-ninguém-responder-em-14-dias-vale-a"></a>

#### Default after 14 days: A

Use the documented direction. Open a new decision request to change it. Token and interface
changes are reversible and require no data changes.

<a name="não-medido"></a>

#### Unverified

Operators had not tried this design as part of the decision. The contrast figures were calculated
from tokens, without a measurement on screen.

<a name="resposta-do-dono"></a>

#### Original owner's decision

The owner approved option A on November 12, 2026. The original message in the PR coordination
chat at 15:15 was "Pode seguir sua recomendação nas decisoes em aberto". The recommendation
in this request was A. Use a new decision request to change the direction.
