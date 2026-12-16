import { NodeMessageProjector } from '../../../src/node-message-projector.js';

type ProjectorOptions = ConstructorParameters<typeof NodeMessageProjector>[0];
type ConsumerKeys =
  | 'notification'
  | 'conversationChange'
  | 'conversationActivity'
  | 'recentRuns'
  | 'sessionGroupChanged';
type TestOptions = Omit<ProjectorOptions, ConsumerKeys> &
  Partial<Pick<ProjectorOptions, ConsumerKeys>>;

export function createTestNodeMessageProjector(options: TestOptions): NodeMessageProjector {
  return new NodeMessageProjector({
    notification: async () => false,
    conversationChange: async () => undefined,
    conversationActivity: async () => false,
    recentRuns: async () => false,
    sessionGroupChanged: async () => {},
    ...options
  });
}
