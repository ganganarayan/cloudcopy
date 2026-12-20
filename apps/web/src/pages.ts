export const PAGES = {
  transfers: { path: '/', label: 'Transfers' },
  current: { path: '/current', label: 'Current Transfers' },
  log: { path: '/log', label: 'Log' },
  trash: { path: '/trash', label: 'Trash' },
  settings: { path: '/settings', label: 'Settings' },
} as const;

export type Page = keyof typeof PAGES;
export const PAGE_IDS = Object.keys(PAGES) as Page[];

export const pageFromUrl = (): Page => PAGE_IDS.find((p) => PAGES[p].path === location.pathname) ?? 'transfers';
