// Offscreen document (reason: BLOBS). Its only job: hold a blob URL while chrome.downloads reads it.
chrome.runtime.onMessage.addListener((message: { target?: string; type?: string; json?: string; url?: string }, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  if (message.type === 'BLOB_URL') sendResponse(URL.createObjectURL(new Blob([message.json ?? ''], { type: 'application/json' })));
  else if (message.type === 'REVOKE' && message.url) { URL.revokeObjectURL(message.url); sendResponse(true); }
  return false;
});
