// Offline planner only. Never reads credentials, writes properties or installs triggers.
// Input must be a private snapshot, never uploaded to GitHub.
export function planReceipts(properties, now = Date.now()) {
  const keep = Object.create(null), counts = {expired:0, blocked:0, retained:0, other:0};
  for (const [key,value] of Object.entries(properties)) {
    const post = key.startsWith('post_idempotency:');
    if (!post && !key.startsWith('packaging_request:')) { counts.other++; continue; }
    try {
      const record = JSON.parse(value);
      const at = Number(record.savedAt || record.startedAt);
      if (!(at > 0 && at <= now)) throw Error();
      if (post && record.state === 'in_progress') throw Error();
      if (now-at > (post ? 1 : 14)*86400000) { counts.expired++; continue; }
      if (!(post ? record.state === 'done' && record.response : record.result)) throw Error();
      keep[key]=value; counts.retained++;
    } catch { counts.blocked++; }
  }
  return {keep, counts, safeForReceiptTransfer:counts.blocked===0};
}
