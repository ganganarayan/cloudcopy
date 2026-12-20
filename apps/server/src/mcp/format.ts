/** DD-MM-YYYY HH:MM in Indian time. The server itself runs in UTC. */
export function formatIST(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(new Date(iso).getTime() + 330 * 60_000).toISOString();
  return `${t.slice(8, 10)}-${t.slice(5, 7)}-${t.slice(0, 4)} ${t.slice(11, 16)}`;
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  for (; n >= 1024 && i < units.length - 1; i++) n /= 1024;
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
