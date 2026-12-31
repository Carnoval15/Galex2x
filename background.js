// Galex2x: clicking the toolbar icon opens the player in a new tab.
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('player.html') });
});
