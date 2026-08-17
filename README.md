# Carom

Carom is a neon top-down paddle duel for the browser. Two paddles trade angled,
spin-curved shots around rotating midfield obstacles in Solo or local Versus.

## Install

```bash
npm ci
```

## Run In Development

```bash
npm run dev
```

## Build The Static Site

```bash
npm run build
```

The production site is written to `dist/`.

## Controls

### Menus

- `Up` / `Down` or `W` / `S`: move selection
- `Enter` or `Space`: confirm
- `Esc`: go back
- `M`: mute toggle
- `` ` ``: debug overlay toggle

### Solo

- Left paddle: `W` / `S` or `Up` / `Down`
- `Esc` or `P`: pause
- `M`: mute

### Versus

- Left paddle: `W` / `S`
- Right paddle: `Up` / `Down`
- `Esc` or `P`: pause
- `M`: mute

## Proof Artifacts

The committed `proof/` directory contains the screenshots and rally clip captured
from the built game with project-local Playwright.
