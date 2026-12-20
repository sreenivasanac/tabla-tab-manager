import { startShareBridge } from '../src/sync/share-bridge';

// The share page of the built-in server. A self-hosted server's share pages get the same script
// at run time (chrome.scripting.registerContentScripts in background.ts), once the person has
// allowed that site. It never runs anywhere else.
export default defineContentScript({
  matches: ['https://tabla.pragnyalabs.com/s/*'],
  runAt: 'document_idle',
  main() {
    startShareBridge(window, (message) => chrome.runtime.sendMessage(message));
  },
});
