const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
const receiptLifetime = 24 * 60 * 60_000;

export class FaeNotifier {
  constructor({ url, token, client, isConnected, store, log }) {
    const address = new URL(url || 'http://127.0.0.1:4174');
    if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || address.pathname !== '/' ||
        address.username || address.password || address.search || address.hash ||
        !/^[\x21-\x7e]{32,256}$/.test(token ?? '') || !client) {
      throw new Error('Invalid FAE notification configuration.');
    }
    this.base = address.origin + '/internal/wecom-dm/shared_bot';
    Object.assign(this, { token, client, isConnected, store, log });
    this.controller = new AbortController();
  }

  start() {
    this.timer = setInterval(() => this.pump(), 5000);
    this.timer.unref();
    return this;
  }

  async request(operation, body) {
    const response = await fetch(this.base + '/' + operation, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.token },
      body: JSON.stringify(body),
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(3000)])
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('FAE notification API unavailable.');
    }
    return response.json();
  }

  pump() {
    if (this.active || this.controller.signal.aborted || !this.isConnected()) return;
    this.active = this.deliver().then(() => { this.unavailable = false; }, () => {
      if (!this.unavailable && !this.controller.signal.aborted) this.log.warn('FAE notification service unavailable; Bridge remains online.');
      this.unavailable = true;
    }).finally(() => { this.active = undefined; });
    return this.active;
  }

  async deliver() {
    const { notice } = await this.request('claim', {});
    if (!notice || !this.isConnected() || this.controller.signal.aborted) return;
    if (!uuidPattern.test(notice.id) || !uuidPattern.test(notice.claim) || !userIdPattern.test(notice.recipient) ||
        typeof notice.text !== 'string' || !notice.text.trim() || Buffer.byteLength(notice.text) > 4096) {
      throw new Error('Invalid FAE notification.');
    }
    const receipts = this.store.data.faeNotificationReceipts ??= {};
    const now = Date.now();
    for (const [id, sentAt] of Object.entries(receipts)) {
      if (sentAt + receiptLifetime <= now) delete receipts[id];
    }
    let outcome = 'sent';
    if (!Object.hasOwn(receipts, notice.id)) {
      try {
        await this.client.sendMessage(notice.recipient, { msgtype: 'markdown', markdown: { content: notice.text } });
        receipts[notice.id] = now;
      } catch {
        outcome = 'retry';
      }
    }
    if (outcome === 'sent') await this.store.save();
    await this.request('ack', { id: notice.id, claim: notice.claim, outcome });
  }

  async close() {
    clearInterval(this.timer);
    this.controller.abort();
    await this.active;
  }
}
