export type PanelOwner = {
  hintId: string;
  panelId: string;
  documentId: string;
  frameDocumentId?: string;
};

export function savePanelUrl(hintId: string, panelId: string) {
  return chrome.runtime.getURL(`hint.html?surface=panel&panelId=${encodeURIComponent(panelId)}#${hintId}`);
}

// The browser-provided sender must also be checked against the live frame tree
// and the top document's host before granting a view or an action.
export function matchesPanelSender(sender: chrome.runtime.MessageSender, tabId: number, panel: PanelOwner) {
  return sender.tab?.id === tabId && sender.frameId !== undefined && sender.frameId > 0 &&
    !!sender.documentId && (!panel.frameDocumentId || sender.documentId === panel.frameDocumentId) &&
    (sender.documentLifecycle === undefined || sender.documentLifecycle === 'active') &&
    sender.url === savePanelUrl(panel.hintId, panel.panelId);
}
