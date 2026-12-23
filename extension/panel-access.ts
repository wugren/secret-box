// A connected document has the same fixed deadline as a web fill.
export class PanelAccess {
  allows(_documentId: string | undefined, expiresAt: number, now: number) {
    return expiresAt > 0 && now < expiresAt;
  }
}
