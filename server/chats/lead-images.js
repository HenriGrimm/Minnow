/** Carry checkout provenance in display links, never grant the Lead a file tool. */
export function leadImageLinks(content, leadId, childId, root) {
  if (!root || !content) return content;
  const prefix = root.replaceAll('\\', '/').replace(/\/$/, '') + '/';
  return content.replace(/\]\(([^()\n]{1,1024}\.(?:png|jpe?g|gif|webp|avif))\)/gi, (original, href) => {
    let path = href.replaceAll('\\', '/').replace(/^\.\//, '');
    if (path.startsWith(prefix)) path = path.slice(prefix.length);
    if (/^lead-images\/|[?#:]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) return original;
    return '](lead-images/' + leadId + '/' + childId + '/' + path.replaceAll(' ', '%20') + ')';
  });
}
