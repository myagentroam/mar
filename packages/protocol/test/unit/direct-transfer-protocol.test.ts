import { describe, expect, it } from 'vitest';
import {
  directBrowserMessageSchema,
  directFileOpenSchema,
  directNodeCommandSchema,
  directServerMessageSchema,
  directTransferDescriptorSchema,
  nodeCapabilitiesSchema,
  nodeWorkbenchCapabilitiesSchema,
  terminalDataFrameSchema,
  terminalDirectBrowserMessageSchema,
  terminalDirectNodeCommandSchema
} from '../../src/index.js';

const uploadId = '54b92a04-ee89-4393-8bc9-ccc6d132b9b0';

describe('workspace direct transfer protocol', () => {
  describe.each([
    {
      name: 'browser prepare',
      schema: terminalDirectBrowserMessageSchema,
      frame: {
        type: 'terminal.direct.prepare',
        requestId: 'request-001',
        nodeId: 'node-1',
        nodeGeneration: 'generation-001',
        transportSessionId: 'transport-001',
        terminalId: 'terminal-1',
        readonly: false
      }
    },
    {
      name: 'Node prepare',
      schema: terminalDirectNodeCommandSchema,
      frame: {
        type: 'terminal.direct.prepare',
        directSessionId: 'terminal-session-01',
        transportSessionId: 'transport-001',
        workbenchConnectionId: 'connection-001',
        nodeGeneration: 'generation-001',
        terminalId: 'terminal-1',
        readonly: false,
        grant: 'a'.repeat(32),
        browserFingerprint: `sha-256 ${'AA:'.repeat(31)}AA`,
        nodeFingerprint: `sha-256 ${'BB:'.repeat(31)}BB`,
        openExpiresAt: 2_000_000,
        expiresAt: 2_000_000
      }
    },
    {
      name: 'Terminal stream attach',
      schema: terminalDataFrameSchema,
      frame: { type: 'attach', terminalId: 'terminal-1' }
    }
  ])('$name replay cursor', ({ schema, frame }) => {
    it.each([0, 42, Number.MAX_SAFE_INTEGER])('preserves safe integer %s', (afterSequence) => {
      expect(schema.parse({ ...frame, afterSequence })).toEqual({ ...frame, afterSequence });
    });

    it.each([Number.MAX_SAFE_INTEGER + 1, -1, 0.5, NaN, Infinity, -Infinity, '1', null, undefined])(
      'rejects invalid cursor %s',
      (afterSequence) => {
        const result = schema.safeParse({ ...frame, afterSequence });
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toEqual(
            expect.arrayContaining([expect.objectContaining({ path: ['afterSequence'] })])
          );
        }
      }
    );
  });

  it('retains explicit root Git download targets but never accepts them for uploads', () => {
    const resource = {
      kind: 'WORKSPACE_FILE',
      workspaceId: 'w',
      path: 'same.txt',
      repositoryPath: ''
    };
    const descriptor = {
      direction: 'DOWNLOAD',
      resource,
      fileName: 'same.txt',
      size: 4,
      revision: 'rev'
    };
    expect(directTransferDescriptorSchema.parse(descriptor).resource).toEqual(resource);
    expect(
      directTransferDescriptorSchema.safeParse({
        direction: 'UPLOAD',
        resource,
        fileName: 'same.txt',
        size: 4,
        uploadId,
        sha256: 'a'.repeat(64)
      }).success
    ).toBe(false);
  });
  it('keeps terminal grants separate from file transfer and rejects extra frames', () => {
    const terminal = {
      type: 'terminal.direct.prepare',
      requestId: 'request-001',
      nodeId: 'node-1',
      nodeGeneration: 'generation-001',
      transportSessionId: 'transport-001',
      terminalId: 'terminal-1',
      afterSequence: 0,
      readonly: false
    };
    expect(terminalDirectBrowserMessageSchema.safeParse(terminal).success).toBe(true);
    expect(
      terminalDirectBrowserMessageSchema.safeParse({ ...terminal, takeover: true }).success
    ).toBe(false);
    expect(directBrowserMessageSchema.safeParse(terminal).success).toBe(false);
    expect(
      terminalDirectBrowserMessageSchema.safeParse({ ...terminal, transfer: {} }).success
    ).toBe(false);
    expect(
      terminalDirectNodeCommandSchema.safeParse({
        type: 'terminal.direct.cancel',
        directSessionId: 'terminal-session-01',
        code: 'TERMINAL_REVOKED',
        grant: 'a'.repeat(32)
      }).success
    ).toBe(false);
  });

  it('publishes a versioned Node capability in both capability projections', () => {
    const capability = {
      apiVersion: 3,
      transport: true,
      upload: true,
      download: true,
      range: true,
      gitCommitBlob: true,
      maxChunkBytes: 512 * 1024
    } as const;
    expect(
      nodeCapabilitiesSchema.parse({
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        workspaceDirectTransfer: capability
      }).workspaceDirectTransfer
    ).toEqual(capability);
    expect(
      nodeCapabilitiesSchema.parse({
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        workspaceDirectTransfer: { ...capability, apiVersion: 2 }
      }).workspaceDirectTransfer?.apiVersion
    ).toBe(2);
    const { directTransfer, sessionGroups } = nodeWorkbenchCapabilitiesSchema.parse({
      manifestVersion: 1,
      revision: 1,
      observedAt: 1,
      platform: 'linux',
      architecture: 'x64',
      conversation: {
        available: false,
        reasonCode: 'UNAVAILABLE',
        itemVersions: [2],
        supportsSessionCursor: false,
        supportsHistoryPaging: false,
        supportsItemFinalSnapshots: false,
        maxPageSize: 1
      },
      runners: [],
      files: {
        available: true,
        reasonCode: null,
        supportsList: true,
        supportsReadRange: true,
        supportsSearch: true,
        maxDirectoryPageSize: 1,
        maxReadBytes: 1,
        maxSearchResults: 1
      },
      directTransfer: { ...capability, futureTransfer: true },
      sessionGroups: { apiVersion: 1, futureGroups: true },
      git: {
        available: false,
        reasonCode: 'UNAVAILABLE',
        supportsCurrentChanges: false,
        supportsTurnChanges: false,
        maxDiffBytes: 1
      },
      terminal: {
        available: false,
        reasonCode: 'UNAVAILABLE',
        supportsPty: false,
        supportsConPty: false,
        supportsReplay: false,
        supportsReadonlyAttach: false,
        supportsTakeover: false,
        maxTerminals: 0,
        maxReplayBytes: 0,
        reconnectWindowMs: 0,
        profiles: []
      }
    });
    expect(directTransfer).toEqual(capability);
    expect(sessionGroups).toEqual({ apiVersion: 1 });
  });

  it('accepts a live whole Workspace file but not an unbounded range or Git snapshot', () => {
    const descriptor = {
      direction: 'DOWNLOAD',
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'w', path: 'a.txt' },
      fileName: 'a.txt',
      size: null
    };
    expect(directTransferDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    for (const change of [
      { range: { offset: 0, length: 2 } },
      { revision: 'rev' },
      {
        resource: {
          ...descriptor.resource,
          path: 'mar-attachment://00000000-0000-4000-8000-000000000001/a.txt'
        }
      },
      { resource: { ...descriptor.resource, kind: 'GIT_COMMIT_BLOB', commit: 'abc' } }
    ])
      expect(directTransferDescriptorSchema.safeParse({ ...descriptor, ...change }).success).toBe(
        false
      );
  });

  it('accepts Workspace upload and bound Range download descriptors', () => {
    expect(
      directTransferDescriptorSchema.parse({
        direction: 'UPLOAD',
        uploadId,
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
        fileName: 'large.bin',
        size: 1024,
        overwrite: false
      })
    ).toMatchObject({ direction: 'UPLOAD', size: 1024 });
    expect(
      directTransferDescriptorSchema.parse({
        direction: 'DOWNLOAD',
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
        fileName: 'large.bin',
        revision: 'revision-1',
        size: 1024,
        range: { offset: 256, length: 512 }
      })
    ).toMatchObject({ direction: 'DOWNLOAD', range: { offset: 256, length: 512 } });
    expect(() =>
      directTransferDescriptorSchema.parse({
        direction: 'DOWNLOAD',
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
        fileName: 'large.bin',
        revision: 'revision-1',
        size: 1024,
        range: { offset: 900, length: 200 }
      })
    ).toThrow();
    expect(() =>
      directTransferDescriptorSchema.parse({
        direction: 'UPLOAD',
        uploadId,
        sha256: '0'.repeat(64),
        resource: {
          kind: 'CONVERSATION_FILE',
          conversationId: 'conversation-1',
          path: 'large.bin'
        },
        fileName: 'large.bin',
        size: 1024
      })
    ).toThrow();
  });

  it('requires a bounded full-file SHA-256 for uploads', () => {
    const descriptor = {
      direction: 'UPLOAD',
      uploadId,
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
      fileName: 'large.bin',
      size: 1024
    };
    expect(() => directTransferDescriptorSchema.parse(descriptor)).toThrow();
    expect(() =>
      directTransferDescriptorSchema.parse({ ...descriptor, sha256: 'g'.repeat(64) })
    ).toThrow();
    expect(
      directTransferDescriptorSchema.parse({ ...descriptor, sha256: '0'.repeat(64) })
    ).toMatchObject({ sha256: '0'.repeat(64) });
  });

  it('requires exactly one ordinary staging ID or Composer attachment identity', () => {
    const descriptor = {
      direction: 'UPLOAD',
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
      fileName: 'large.bin',
      size: 1024,
      sha256: '0'.repeat(64)
    };
    const composerAttachment = { id: 'composer-upload-1', mime: 'application/octet-stream' };
    expect(directTransferDescriptorSchema.safeParse(descriptor).success).toBe(false);
    expect(directTransferDescriptorSchema.safeParse({ ...descriptor, uploadId }).success).toBe(
      true
    );
    expect(
      directTransferDescriptorSchema.safeParse({ ...descriptor, composerAttachment }).success
    ).toBe(true);
    expect(
      directTransferDescriptorSchema.safeParse({ ...descriptor, composerAttachment, uploadId })
        .success
    ).toBe(false);
  });

  it('accepts an ICE connection confirmation and rejects caller-supplied pair details', () => {
    expect(
      directBrowserMessageSchema.parse({
        type: 'direct.connected',
        directSessionId: 'direct_1234'
      })
    ).toBeTruthy();
    expect(() =>
      directBrowserMessageSchema.parse({
        type: 'direct.connected',
        directSessionId: 'direct_1234',
        pair: { localAddress: '198.18.0.1' }
      })
    ).toThrow();
  });

  it('binds file admission to one carrier key instead of per-stream Node RPC', () => {
    expect(
      directBrowserMessageSchema.parse({
        type: 'direct.prepare',
        requestId: 'request_1234',
        nodeId: 'node-1',
        nodeGeneration: 'generation_1',
        purpose: 'TRANSPORT'
      }).type
    ).toBe('direct.prepare');
    const command = directNodeCommandSchema.parse({
      type: 'direct.prepare',
      directSessionId: 'direct_1234',
      workbenchConnectionId: 'connection_1',
      nodeGeneration: 'generation_1',
      purpose: 'TRANSPORT',
      expiresAt: Date.now() + 60_000,
      fileTicketKey: 'a'.repeat(43),
      userAuthorization: { userId: 1 }
    });
    expect(command.type).toBe('direct.prepare');
    if (command.type !== 'direct.prepare') throw new Error('DIRECT_PREPARE_EXPECTED');
    expect(command.purpose).toBe('TRANSPORT');
    expect(command.fileTicketKey).toBe('a'.repeat(43));

    // The carrier key is a 43-character base64url secret; other shapes are rejected.
    expect(
      directNodeCommandSchema.safeParse({ ...command, fileTicketKey: 'a'.repeat(42) }).success
    ).toBe(false);
    expect(
      directNodeCommandSchema.safeParse({ ...command, fileTicketKey: '!'.repeat(43) }).success
    ).toBe(false);

    // TRANSFER no longer travels over the Node control channel.
    expect(
      directNodeCommandSchema.safeParse({
        ...command,
        purpose: 'TRANSFER',
        transportSessionId: 'transport_1234',
        transfer: {
          direction: 'DOWNLOAD',
          resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
          fileName: 'large.bin',
          size: 1024,
          revision: 'revision-1'
        }
      }).success
    ).toBe(false);
  });

  it('removes per-stream file grant messages from both control directions', () => {
    const expiresAt = Date.now() + 60_000;
    // A legacy Node grant command is not a command; admission is verified from the ticket.
    expect(
      directNodeCommandSchema.safeParse({
        type: 'direct.grant',
        directSessionId: 'direct_1234',
        transportSessionId: 'transport_1234',
        grant: 'a'.repeat(32),
        browserFingerprint: `sha-256 ${'AA:'.repeat(31)}AA`,
        nodeFingerprint: `sha-256 ${'BB:'.repeat(31)}BB`,
        openExpiresAt: expiresAt,
        expiresAt
      }).success
    ).toBe(false);
    // The Web receives the ticket inside direct.prepared, never as a separate grant frame.
    expect(
      directServerMessageSchema.safeParse({
        type: 'direct.grant',
        directSessionId: 'direct_1234',
        grant: 'a'.repeat(32),
        openExpiresAt: expiresAt,
        expiresAt
      }).success
    ).toBe(false);
    expect(
      directServerMessageSchema.safeParse({
        type: 'direct.prepared',
        requestId: 'request_1234',
        directSessionId: 'direct_1234',
        nodeId: 'node-1',
        nodeGeneration: 'generation_1',
        purpose: 'TRANSFER',
        expiresAt,
        transportSessionId: 'transport_1234',
        grant: 'a'.repeat(32)
      }).success
    ).toBe(true);
  });

  it('keeps the ticket payload strict and limited to one file descriptor', () => {
    const open = {
      directSessionId: 'direct_1234',
      transfer: {
        direction: 'DOWNLOAD',
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
        fileName: 'large.bin',
        size: 1024,
        revision: 'revision-1'
      },
      expiresAt: Date.now() + 60_000
    };
    expect(directFileOpenSchema.parse(open)).toEqual(open);
    expect(directFileOpenSchema.safeParse({ ...open, fileTicketKey: 'a'.repeat(43) }).success).toBe(
      false
    );
    expect(
      directFileOpenSchema.safeParse({ ...open, transfer: { ...open.transfer, extra: 1 } }).success
    ).toBe(false);
  });
});
