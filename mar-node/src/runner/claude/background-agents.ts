import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

type TerminalStatus = 'COMPLETED' | 'FAILED' | 'INTERRUPTED';
interface AgentTask {
  runId?: string;
  // Only a receipt for a public Agent card can bind an update target.
  cardId?: string;
  state: 'foreground' | 'background' | 'ambient' | TerminalStatus;
}

/** Joins Claude's process-wide background snapshots to public Agent launch receipts. */
export class ClaudeBackgroundAgents {
  private readonly tasks = new Map<string, AgentTask>();
  private readonly launches = new Map<string, AgentTask>();
  private sawBackground = false;
  private running = false;

  constructor(private readonly publish: (toolId: string, status: TerminalStatus) => void) {}

  get pending(): boolean {
    // A notification can leave the live set before the parent has reviewed it.
    return (
      (this.running && this.sawBackground) ||
      [...this.tasks.values()].some((task) => task.state === 'background')
    );
  }

  private task(id: string, runId?: string): AgentTask | undefined {
    let task = this.tasks.get(id);
    if (task?.runId && runId && runId < task.runId) return undefined;
    if (!task || (runId && task.runId && runId !== task.runId)) {
      if (task) this.close(task, 'INTERRUPTED');
      task = { state: 'foreground' };
      this.tasks.set(id, task);
    }
    if (runId) task.runId = runId;
    return task;
  }

  private background(task: AgentTask): void {
    if (task.state !== 'foreground') return;
    task.state = 'background';
    this.sawBackground = true;
  }

  private close(task: AgentTask, status: TerminalStatus): void {
    if (task.state !== 'background' && task.state !== 'foreground') return;
    task.state = status;
    if (task.cardId) this.publish(task.cardId, status);
  }

  receipt(
    id: string | undefined,
    toolId: string,
    launched: boolean
  ): TerminalStatus | 'IN_PROGRESS' {
    // A retry of an old receipt must not bind its card to a resumed task with the same id.
    const task =
      this.launches.get(toolId) ??
      (id ? (this.tasks.get(id) ?? (launched ? this.task(id) : undefined)) : undefined);
    if (!task) return 'COMPLETED';
    this.launches.set(toolId, task);
    if (launched) this.background(task);
    if (task.state === 'foreground' || task.state === 'ambient') return 'COMPLETED';
    if (task.state !== 'background') return task.state;
    task.cardId = toolId;
    return 'IN_PROGRESS';
  }

  finish(): void {
    for (const task of this.tasks.values()) this.close(task, 'INTERRUPTED');
  }

  observe(message: SDKMessage): void {
    if (message.type !== 'system') return;
    if (message.subtype === 'session_state_changed') {
      this.running = message.state !== 'idle';
    } else if (message.subtype === 'background_tasks_changed') {
      const live = new Set<string>();
      for (const entry of message.tasks) {
        if (entry.task_type !== 'local_agent') continue;
        live.add(entry.task_id);
        const task = this.task(entry.task_id, entry.run_id);
        if (
          !task ||
          (task.state !== 'foreground' && task.state !== 'background' && task.state !== 'ambient')
        )
          continue;
        if (entry.ambient) {
          if (task.state === 'background') this.close(task, 'INTERRUPTED');
          task.state = 'ambient';
          delete task.cardId;
        } else {
          if (task.state === 'ambient') task.state = 'foreground';
          this.background(task);
        }
      }
      // The SDK sends terminal notifications before removal. Absence alone is not success.
      for (const [id, task] of this.tasks)
        if (task.state === 'background' && !live.has(id)) this.close(task, 'INTERRUPTED');
    } else if (message.subtype === 'task_started' && message.task_type === 'local_agent') {
      const task = this.task(message.task_id, message.run_id);
      if (!task) return;
      if (message.tool_use_id) this.launches.set(message.tool_use_id, task);
      if (message.ambient || message.skip_transcript) {
        if (task.state === 'foreground') task.state = 'ambient';
      } else if (message.is_backgrounded) this.background(task);
    } else if (message.subtype === 'task_updated' && message.patch.is_backgrounded) {
      const task = this.tasks.get(message.task_id);
      if (task && (!task.runId || !message.run_id || task.runId === message.run_id))
        this.background(task);
    } else if (message.subtype === 'task_notification') {
      const task = this.tasks.get(message.task_id);
      if (!task || (task.runId && message.run_id && task.runId !== message.run_id)) return;
      this.close(
        task,
        message.status === 'completed'
          ? 'COMPLETED'
          : message.status === 'failed'
            ? 'FAILED'
            : 'INTERRUPTED'
      );
    }
  }
}
