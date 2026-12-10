/**
 * The colours VocabReader's pieces of the page share -- the word card, the
 * post-reading screen and its button -- as custom properties on each shadow
 * root's host. A custom property survives the host's `all: initial` and is
 * inherited by everything in the shadow tree, so each piece puts this ahead of
 * its own stylesheet and reads the values from here.
 *
 * Each file used to carry its own copy, and the copies drifted apart: in dark
 * mode the card was blue-grey while the screen, its button and the toast were
 * warm, and in light mode the two disagreed by a shade on the background, the
 * button outlines and hovers, and the grey of secondary text (2026-09-29). The
 * light values below are the card's, which the reader looks at most; the dark
 * ones are the screen's warm greys, which three of the four pieces already
 * used and which belong to the same family as the light theme's paper and
 * amber. A value only one piece uses stays in that piece's stylesheet.
 *
 * Loaded before popup.js and screen.js (manifest.json); the manual test pages
 * load it too.
 */

globalThis.VK ??= {};

VK.THEME_CSS = `
  :host {
    --vk-text: #17161a;
    --vk-text-soft: #5d584f;
    --vk-text-muted: #7d786e;
    --vk-surface: #fff;
    --vk-surface-sunk: #faf8f3;
    --vk-hover: #f4f1ea;
    --vk-border: #ddd8ce;
    --vk-button-bg: #fff;
    --vk-button-border: #ddd8ce;
    --vk-gold: #8a6d1f;
    --vk-gold-soft: #a08a3c;
    --vk-chip-bg: #eee9dc;
    --vk-chip-text: #7a6a33;
    --vk-skeleton: #ece7dc;
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --vk-text: #e8e4dc;
      --vk-text-soft: #b0aaa1;
      --vk-text-muted: #a29d95;
      --vk-surface: #201f1c;
      --vk-surface-sunk: #2a2824;
      --vk-hover: #34312b;
      --vk-border: #3a3833;
      --vk-button-bg: #2a2824;
      --vk-button-border: #46433c;
      --vk-gold: #e0bb5e;
      --vk-gold-soft: #d6b054;
      --vk-chip-bg: #3a3529;
      --vk-chip-text: #d6b054;
      --vk-skeleton: #35322c;
    }
  }
`;
