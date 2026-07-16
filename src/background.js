// Service worker: toggles the in-page overlay when the toolbar icon is clicked.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'M3E_TOGGLE' });
  } catch (err) {
    // Content script not present (e.g. chrome:// pages, or page loaded before install).
    console.warn('[m3e] could not reach content script:', err?.message);
  }
});
