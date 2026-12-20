// The worker owns the deadline. Only a live document admitted before it can keep reading.
export class PanelAccess {
  private readonly connected = new Set<string>();
  private readonly admitted = new Set<string>();

  open(documentId: string) {
    this.connected.add(documentId);
  }

  close(documentId: string) {
    this.connected.delete(documentId);
    this.admitted.delete(documentId);
  }

  reset() {
    this.admitted.clear();
  }

  admit(documentId: string | undefined, expiresAt: number, now: number) {
    if (documentId && this.connected.has(documentId) && now < expiresAt) this.admitted.add(documentId);
  }

  allows(documentId: string | undefined, expiresAt: number, now: number) {
    return expiresAt > 0 && (now < expiresAt || (!!documentId && this.admitted.has(documentId)));
  }

  get retained() {
    return this.admitted.size > 0;
  }
}
