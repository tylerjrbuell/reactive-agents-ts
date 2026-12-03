/**
 * One line icon per top-level sidebar group, keyed by the group's label
 * (the names in src/data/docs-map.ts, which tests keep equal to the sidebar).
 *
 * One style for all: a 24 x 24 grid, no fill, `currentColor` stroke 1.6 with
 * round caps and joins (set in components/GroupIcon.astro). The value is the
 * inner SVG markup. They are decorative: the group name beside the icon is the
 * label, so the component renders them `aria-hidden`. Drawn by hand; no icon
 * font or package. tests/diagrams.test.ts fails when a sidebar group has no
 * icon or an icon has no group.
 */
export const GROUP_ICONS: Readonly<Record<string, string>> = {
  // A play mark: start here.
  "Get Started": '<circle cx="12" cy="12" r="8.5"/><path d="M10.5 8.8v6.4l5-3.2z"/>',
  // Blocks being stacked.
  Build: '<rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/><rect x="8.5" y="4" width="7" height="7" rx="1"/>',
  // A browser window.
  "Frontend & UI": '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9.5h17M7 14h5"/>',
  // The loop, with the model at its centre.
  "Reasoning & Harness": '<path d="M19.5 12a7.5 7.5 0 1 1-2.6-5.7"/><path d="M17.5 3.5v3.3h-3.3"/><circle cx="12" cy="12" r="1.6"/>',
  // An eye.
  "Observe & Verify": '<path d="M2.8 12s3.3-6 9.2-6 9.2 6 9.2 6-3.3 6-9.2 6-9.2-6-9.2-6z"/><circle cx="12" cy="12" r="2.6"/>',
  // A studio window split into panels.
  "Cortex Studio": '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15M9.5 11h11"/>',
  // A shield with a check.
  "Safety & Control": '<path d="M12 3.5 5 6.2v5.3c0 4.200 2.900 7.400 7 9 4.100-1.600 7-4.800 7-9V6.2z"/><path d="M9 12l2.200 2.200L15.200 10"/>',
  // One node linked to two others.
  "Connect & Extend": '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.200 10.800 15.800 7.200M8.200 13.200l7.600 3.600"/>',
  // Up and out of the tray.
  "Ship to Production": '<path d="M12 15V4M8 8l4-4 4 4"/><path d="M5 13v5.500a1.500 1.500 0 0 0 1.500 1.500h11a1.500 1.500 0 0 0 1.500-1.500V13"/>',
  // Layers.
  "How It Works": '<path d="M12 3.500 3.500 8l8.500 4.500L20.500 8z"/><path d="M3.500 12l8.500 4.500 8.500-4.500M3.500 16l8.500 4.500 8.500-4.500"/>',
  // An open book.
  Cookbook: '<path d="M12 6.500c-2-1.300-4.600-1.800-8-1.500v13c3.400-.300 6 .200 8 1.500 2-1.300 4.600-1.800 8-1.500V5c-3.400-.300-6 .200-8 1.500zM12 6.500v13"/>',
  // A question mark.
  "Help & More": '<circle cx="12" cy="12" r="8.500"/><path d="M9.600 9.600a2.500 2.500 0 1 1 3.600 2.200c-.800.400-1.200 1-1.200 1.900"/><path d="M12 16.600v.100"/>',
  // Braces: the API.
  Reference:
    '<path d="M9 4.500H8a2 2 0 0 0-2 2v3.200c0 1-.600 1.800-1.500 2.300.900.500 1.500 1.300 1.500 2.300v3.200a2 2 0 0 0 2 2h1"/>' +
    '<path d="M15 4.500h1a2 2 0 0 1 2 2v3.200c0 1 .600 1.800 1.500 2.300-.900.500-1.500 1.300-1.500 2.300v3.200a2 2 0 0 1-2 2h-1"/>',
};
