// Generates the branded static social-preview image (public/og-default.png).
// Run after changing branding: `bun apps/docs/scripts/gen-og-image.ts` (any cwd).
// Referenced site-wide as og:image / twitter:image via src/components/Head.astro.
//
// Rules for the text: the product name, the ratified tagline and the docs URL.
// No counts (packages, strategies, phases, tests): a share image is cached by
// every platform for months and cannot follow metrics.json.
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const OUT = fileURLToPath(new URL("../public/og-default.png", import.meta.url));
const FONT = "Liberation Sans, DejaVu Sans, sans-serif";
const W = 1200,
  H = 630;
const svg = `
<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0b0a16"/>
      <stop offset="0.55" stop-color="#160f2e"/>
      <stop offset="1" stop-color="#241548"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.82" cy="0.18" r="0.6">
      <stop offset="0" stop-color="#7c3aed" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#7c3aed" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <rect width="${W}" height="${H}" fill="url(#glow)"/>
  <rect x="0" y="0" width="14" height="${H}" fill="#7c3aed"/>
  <text x="86" y="150" font-family="${FONT}" font-size="26" font-weight="bold" letter-spacing="3" fill="#a78bfa">OPEN SOURCE &#183; TYPESCRIPT &#183; MIT</text>
  <text x="84" y="246" font-family="${FONT}" font-size="88" font-weight="bold" fill="#ffffff">Reactive Agents</text>
  <text x="86" y="322" font-family="${FONT}" font-size="36" font-weight="bold" fill="#e9e4ff">Build on a transparent harness that you can control</text>
  <text x="86" y="368" font-family="${FONT}" font-size="36" font-weight="bold" fill="#e9e4ff">and adapts to your use-case.</text>
  <text x="86" y="430" font-family="${FONT}" font-size="30" fill="#9a8fc7">An open-source TypeScript framework for building agents,</text>
  <text x="86" y="472" font-family="${FONT}" font-size="30" fill="#9a8fc7">powered by the Catalyst Harness.</text>
  <rect x="86" y="516" width="400" height="60" rx="30" fill="#7c3aed"/>
  <text x="286" y="555" text-anchor="middle" font-family="${FONT}" font-size="26" font-weight="bold" fill="#ffffff">docs.reactiveagents.dev</text>
</svg>`;

await sharp(Buffer.from(svg)).png().toFile(OUT);
console.log(`${OUT} written`);
