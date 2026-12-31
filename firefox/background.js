// Galex2x Firefox background script (Manifest V3 event page).
const API = globalThis.browser || globalThis.chrome;
API.action.onClicked.addListener(() => {
  API.tabs.create({ url: API.runtime.getURL('player.html') });
});
