import type { Page } from '@playwright/test';
import { NodeStreamMux } from '../../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../../packages/protocol/src/node-stream-wire.js';

// Exercise the application's own conversation file stream, not a browser service.
export async function previewFiles(page: Page) {
  const reads: string[] = [];
  const files = new Map(
    Object.entries({
      'one.html': `<title>Preview source</title><link rel="stylesheet" href="theme.css"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Ccircle cx='8' cy='8' r='8'/%3E%3C/svg%3E"><body><button style="background-image:url('tile (1).svg#first')" onclick="document.title='Clicked'">Change</button><input value="Copy me"><textarea></textarea><textarea aria-label="Other editor"></textarea><a href="two.htm" target="_blank">Next</a><a href="https://outside.invalid/">External</a><script src="app.js"></script></body>`,
      'shrink.html': '<h1>Small again</h1>',
      'repeat.html': '<img src="picture.png">'.repeat(16) + '<script src="after.js"></script>',
      'fits.html': '<link rel="stylesheet" href="fits.css"><p>Fits</p>',
      'fits.css': 'b{background:url(picture.png)}'.repeat(8) + 'p{color:rgb(10,20,30)}',
      'repeat-css.html':
        '<link rel="stylesheet" href="repeat.css"><script src="after.js"></script>',
      'repeat.css':
        'p{background:url(picture.png)}'.repeat(10) + 'b{background:url(tile%20%281%29.svg)}',
      'picture.png': 'x'.repeat(1024 * 1024),
      'after.js': '',
      'over.html': '<img src="large.png">',
      'large.png': 'small',
      'two.htm': '<title>Ready: two.htm</title><h1>Second</h1>',
      'app.js':
        ' '.repeat(512 * 1024) +
        `document.title='Ready: one.html';
       window.addEventListener('message',e=>{if(e.ports.length)document.body.dataset.foreignChannel='true'});`,
      'tile.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'theme.css': `/* previously url(large.png) */
        button{color:rgb(10, 20, 30)}
        input{background-image:url("tile%20%281%29.svg#second")}
        body::after{content:'url(large.png)'}`
    })
  );
  const projections = Array.from(files, ([name, source]) => ({
    id: name,
    conversationId: 'conversation-1',
    relativePath: name === 'tile.svg' ? 'tile (1).svg' : name,
    category: 'FILE' as const,
    displayName: name,
    mimeType: name.endsWith('.js')
      ? 'text/javascript'
      : name.endsWith('.css')
        ? 'text/css'
        : 'text/html',
    size:
      name === 'shrink.html'
        ? 17 * 1024 * 1024
        : name === 'large.png'
          ? 16 * 1024 * 1024
          : Buffer.byteLength(source),
    source: 'AGENT' as const,
    createdAt: 1,
    updatedAt: 1
  }));
  for (const file of projections) {
    await page.route('**/files/' + file.id + '/metadata', (route) => route.fulfill({ json: file }));
    await page.route('**/files/' + file.id + '/stream-ticket', (route) =>
      route.fulfill({ json: { ticket: file.id } })
    );
  }
  await page.routeWebSocket(/\/api\/relay\/node-1\?conversationId=conversation-1$/u, (socket) => {
    const mux = new NodeStreamMux({
      maxStreams: 4,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        const html = files.get(grant);
        if (kind !== 'conversation-file-download' || html === undefined) return;
        reads.push(grant);
        return async (stream) => {
          await stream.write(Buffer.from(html));
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  return {
    reads,
    projections,
    shrink(id: string) {
      const file = projections.find((item) => item.id === id)!;
      file.size = Buffer.byteLength(files.get(id)!);
      file.updatedAt++;
    }
  };
}
