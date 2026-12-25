// Words and addresses written by strangers. Runs in Node and in a browser.
export const clean = (text: unknown, max: number) => {
  const flat = typeof text === "string" ? text.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};
/** Only addresses on the open internet. A stranger could name a machine inside your own network. */
export function publicUrl(text: unknown): URL | undefined {
  if (typeof text !== "string" || text.length > 600) return;
  let url: URL;
  try { url = new URL(text); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return;
  if (!/\.[a-z][a-z0-9-]+$/i.test(url.hostname) || /\.(local|localhost|internal|lan|home|arpa|test|example)$/i.test(url.hostname)) return;
  url.hash = "";
  return url;
}
