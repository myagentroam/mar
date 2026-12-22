import { describe, expect, it } from 'vitest';
import {
  createEnvelope,
  decodeByteFrame,
  decodeFileRelayFrame,
  encodeFileRelayEnvelope,
  encodeFileRelayFrame,
  FILE_RELAY_CHUNK_BYTES,
  isFileRelayOperation,
  nodeEnvelopeSchema,
  workspacePreviewSchema,
  workspacePreviewReadSchema,
  watchEventSchema,
  restoreFileRelayBody
} from '../../src/index.js';

describe('binary file relay', () => {
  it('binds the Workspace site to a single watch and rejects unsafe resources', () => {
    const identity = {
      workspaceId: 'w',
      workbenchConnectionId: 'connection-1',
      watchId: 'watch-123',
      previewId: 'preview-123'
    };
    const open = { ...identity, action: 'open', path: 'pages/demo.htm' };
    expect(workspacePreviewSchema.parse({ ...open, extra: true })).toEqual(open);
    expect(workspacePreviewSchema.safeParse({ ...open, path: '../test.html' }).success).toBe(false);
    const read = { ...identity, path: 'assets/app.js', offset: 0, limit: FILE_RELAY_CHUNK_BYTES };
    expect(workspacePreviewReadSchema.parse({ ...read, extra: true })).toEqual(read);
    expect(workspacePreviewReadSchema.safeParse({ ...read, limit: read.limit + 1 }).success).toBe(
      false
    );
    const event = {
      ...identity,
      type: 'watch.workspace.html.changed',
      nodeId: 'n',
      nodeGeneration: 'generation-1'
    };
    expect(watchEventSchema.parse({ ...event, extra: true })).toEqual(event);
    expect(watchEventSchema.safeParse({ ...event, previewId: '' }).success).toBe(false);
  });
  it.each(['conversation.runtime.html.read', 'workspace.html.read'] as const)(
    'relays %s bytes separately from the control grant',
    (operation) => {
      expect(isFileRelayOperation(operation.replace('.read', '.preview'), {})).toBe(false);
      expect(isFileRelayOperation(operation, {})).toBe(true);
      const bytes = Buffer.from('<title>Document</title>');
      const { metadata, payload } = decodeFileRelayFrame(
        encodeFileRelayEnvelope(
          createEnvelope('node.response', { result: { offset: 0, bytes } }),
          operation
        )
      );
      const envelope = nodeEnvelopeSchema.parse(metadata.envelope);
      expect(envelope.payload).toEqual({ result: { offset: 0 } });
      restoreFileRelayBody(envelope, operation, payload, metadata.byteLength);
      expect(envelope.payload).toEqual({ result: { offset: 0, bytes: payload } });
      expect(Buffer.from(payload).equals(bytes)).toBe(true);
    }
  );

  it('keeps a full chunk outside metadata and keeps the Terminal payload bound unchanged', () => {
    const bytes = new Uint8Array(FILE_RELAY_CHUNK_BYTES).fill(0xff);
    const operation = 'workspace.file.content.read';
    const response = createEnvelope('node.response', { result: { file: { offset: 0, bytes } } });
    const wire = encodeFileRelayEnvelope(response, operation);
    const { metadata, payload } = decodeFileRelayFrame(wire);
    expect(metadata.type).toBe('file.response');
    expect(metadata.byteLength).toBe(bytes.length);
    expect(nodeEnvelopeSchema.parse(metadata.envelope).payload).toEqual({
      result: { file: { offset: 0 } }
    });
    expect(Buffer.compare(payload, bytes)).toBe(0);
    expect(() => decodeByteFrame(wire)).toThrow('BYTE_FRAME_LIMIT');
    expect(() => encodeFileRelayFrame({}, new Uint8Array(bytes.length + 1))).toThrow(
      'BYTE_FRAME_LIMIT'
    );
  });

  it('distinguishes an empty download from a missing or mismatched binary body', () => {
    const operation = 'workspace.git.commit.file.content.read';
    const response = createEnvelope('node.response', {
      result: { file: { size: 0, offset: 0, bytes: new Uint8Array() } }
    });
    const { metadata, payload } = decodeFileRelayFrame(
      encodeFileRelayEnvelope(response, operation)
    );
    const envelope = nodeEnvelopeSchema.parse(metadata.envelope);
    expect(() => restoreFileRelayBody(envelope, operation, payload, undefined)).toThrow(
      'MESSAGE_INVALID'
    );
    expect(() => restoreFileRelayBody(envelope, operation, payload, 1)).toThrow('MESSAGE_INVALID');
    restoreFileRelayBody(envelope, operation, payload, metadata.byteLength);
    expect(envelope.payload).toEqual({
      result: { file: { size: 0, offset: 0, bytes: new Uint8Array() } }
    });
    expect(() => restoreFileRelayBody(envelope, operation, payload, 0)).toThrow('MESSAGE_INVALID');
    expect(() => decodeFileRelayFrame(JSON.stringify(metadata))).toThrow('BYTE_FRAME_INVALID');
  });

  it('keeps Browser file authorization and other non-chunk operations on control', () => {
    const command = (action: string) => ({ payload: { command: { action } } });
    expect(isFileRelayOperation('browser.upload', command('stream'))).toBe(false);
    expect(isFileRelayOperation('browser.upload', command('finish'))).toBe(false);
    expect(isFileRelayOperation('browser.download', command('stream'))).toBe(false);
    expect(isFileRelayOperation('browser.download', command('workspace'))).toBe(false);
    expect(isFileRelayOperation('workspace.file.content.read', { preview: {} })).toBe(false);
    expect(isFileRelayOperation('conversation.runtime.files.upload.complete', {})).toBe(false);
  });
});
