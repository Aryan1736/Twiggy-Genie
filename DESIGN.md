# Twiggy Genie — Genie Street design system
Version 1.0 | 22 Dec 2026 | Design handoff for P5 (frontend)
Visual direction and two references approved by Aryan in chat. Numeric component specifications below are proposed implementation defaults, not a new scope approval. **Do not implement until owner authorizes P5.**

## Mandatory reading / precedence
- [Repository instructions](AGENTS.md), [requirements](docs/REQUIREMENTS.md), [status](docs/STATUS.md), [contracts](docs/CONTRACTS.md), and actual implementation remain authoritative for security, behavior, scope and data.
- This file is authoritative for visual style. [Screens](docs/design/SCREENS.md) specifies layouts; [frontend integration](docs/FRONTEND.md) maps them to real behavior; [acceptance](docs/design/ACCEPTANCE.md) defines review gates.
- Visually inspect BOTH [desktop chat](docs/design/mockups/desktop-chat.png) and [mobile journey](docs/design/mockups/mobile-journey.png) before designing. Keep layout and personality recognizable. Neither mockup is an API specification. Explicit corrections in frontend integration override mockup details.
- If references conflict, use the text spec and report the conflict. If a needed capability is missing, omit it or stop for owner coordination; do not invent an endpoint, field, tool, result, or approved design. Never replace a working contract to match a picture.

## Product personality
A friendly orange chef-genie helping Indian users order food through natural language. Fun, tactile, expressive street-food poster energy framing a calm, readable conversational workspace. The application is the hero, not a marketing site. Brand lockup: `twiggy` in charcoal, `genie.` in orange, lowercase heavy rounded type, optically aligned. A small original chef-genie mascot with white chef hat, orange body, bold charcoal ink outline, warm smile and yellow sparkle accents. Mascot is not a real restaurant, person or AI provider logo.

## Design tokens (exact)
| Token | Value | Use |
|---|---|---|
| cream | #FFF6E5 | App background, warm empty surfaces |
| orange | #FF6326 | Primary action, illustration and brand |
| haldi | #FFD447 | Selected nav, restrained accent/sticker |
| mint | #BDE8A1 | Positive states, add actions |
| ink | #24201C | Text, outlines, hard shadows |
| rice | #FFFDFA | Cards, composer, receipts |
| pale-peach | #FFE0B9 | User chat bubble |
| subtle-line | #D4C5AD | Quiet separators |
| muted-ink | #695747 | Secondary text |
| pale-yellow | #FFF0B9 | Caution, pending |
| danger | #A52626 | Error text |
| success-ink | #275E32 | Positive text |
Use ink text on bright orange, yellow and mint (white on primary orange may fail contrast; test). Use status icon plus text, never color alone. No generic blue/purple gradients, glass, dark theme requirement, or decorative multicolor gradients. Secondary tokens are proposed extensions to approved palette; verify contrast.

### Type
- Heading/logo: Bricolage Grotesque, 700–900; fall back to system sans.
- Body/UI: DM Sans, 400–700, 16px default, 1.5 line height; labels 14px, helper 13px minimum.
- Technical metadata: IBM Plex Mono, 12–13px only when relevant.
- Desktop hero 48–60px / 1.05; mobile 34–42px; page headings 28–36px; panel titles 22–26px; cards 17–18px. Numbers tabular where supported. Use actual licensed fonts when available; do not fake font files.
- Words first, icons second; friendly short copy. Avoid forced Hinglish or jokes during consent/errors.

### Geometry
Use 4px grid: 4/8/12/16/20/24/32/40/48. Main app gutters 20–24px desktop, 16px mobile. Card radius 14px, primary button 12px, composer 20px, small controls 8px. Prominent outline 2px ink; ordinary outlines 1px warm neutral. Primary buttons/selected feature cards hard shadow 0 4px 0 ink; hover shift up 1px, press down 2px, reduced-motion safe. No heavy shadow on every message. Body surfaces mostly flat. Minimum touch target 44x44. Visible 2px+ focus ring with offset. Use icon library with consistent 20–24px stroke icons; no ornamental emoji clutter.

### Reusable components
- Brand header: lockup, necessary location selector and account access. No nonfunctional notification bell.
- Nav: New craving (orange), Ask Genie (yellow selected), Explore food, order tracking/history only as supported, Preferences. Recent conversations and honest derived labels.
- Constraints strip: saved diet, listed allergens excluded, budget if set, edit. Distinguish saved vs conversation constraints. Never claim verified allergen-free status.
- Message: user peach aligned right; Genie response left with small chef avatar; readable max-width 720px; plain safe text/limited safe formatting.
- Tool trace: green-tinted neutral surface, real pending/complete/rejected/uncertain rows, actual call name and measured duration. Expand technical detail on demand; show no invented thought process.
- Dish card: illustrative photo optional, name/restaurant/price/ETA, actual Add button, no invented ratings or badges. Use warm neutral thumbnail placeholder if no asset. Never render entire mockup as UI.
- Basket: mint label/ribbon, line items and quantity controls, budget bar, warnings, total, review button; no invented charges. Show exact server total.
- Confirmation: clear receipt, amount, address, expiry, affirmative and reject controls; second stage visually distinct; no preselected consent.
- Status timeline: actual recorded stages and times, simulator notice. Cancellation only when valid.
- Inputs: label, value, helper/error, focus/disabled/pending states. Composer remains reachable on small screens. Block repeated submission while pending, show recovery state.

### Authentication layout (approved)
- **Desktop (`> 960px`)**: 55/45 split layout on `cream` (`#FFF6E5`) with a sticky `haldi` (`#FFD447`) poster branding panel on the left (`2px` ink outline, `24px` radius, hard shadow) and a centered `rice` (`#FFFDFA`) auth card on the right so longer signup fields scroll naturally without clipping.
- **Branding panel**: `twiggy genie.` lockup, eyebrow (`YOUR AI FOOD COMPANION`), headline (`You crave it. Genie gets it.`), supporting copy (`Discover, order and satisfy your cravings. All through a simple conversation.`), bottom tagline (`CHAT. CRAVE. ORDER. REPEAT.`), and the existing `/assets/genie-mascot-wave.jpg` mascot framed in a `cream` circular sticker badge with two playful conversation bubbles (`Pizza tonight?`, `Under ₹300?`) and crisp outlined SVG sparkles.
- **Auth panel**: Segmented Log in / Sign up tabs with smooth highlight transition, password visibility toggle (`44×44` target), subtle signup field reveal animation, and all CSS animations disabled under `prefers-reduced-motion: reduce`.
- **Mobile (`<= 960px`)**: Single-column stack with a compact yellow branding header above the form (bubbles and sparkles hidden to prevent clutter/overflow).

## Assets
Approved PNGs are visual references, not source assets or literal page screenshots for embedding. Create or obtain a consistent original transparent chef-genie illustration (hero, avatar, optional tracking) and approved category food imagery separately; record provenance/license before including in app. Illustrative images must not claim to depict a specific catalogue restaurant's actual dish. No scraping or repurposing third-party brand art, no fake missing photos. If none are available, use a clean food icon/placeholder and request asset approval rather than redesigning the interface. Use CSS for simple underlines, ticket-like accents, dividers and borders. Prefer no decorative clutter inside data-heavy states.

## Do not drift
No generic SaaS statistics, floating chatbot, stock gradient/AI-sparkle brand, landing-page scroll spectacle, unapproved feature surfaces, arbitrary layout changes or new font/color system. Use whitespace, legible hierarchy and restrained decorations. Preserve the approved look even when data is empty or errors occur. For changes to visual fundamentals, propose a comparison first and wait for approval.
