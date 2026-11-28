/**
 * Console TaskSink (TASK_SINK=console, the default): prints one line per task. No network.
 * Same privacy contract as every sink: the title carries first name + cohort + task type only.
 */
import type { Writable } from "node:stream";
import type { TaskOut, TaskSink, TaskUpdate } from "./taskSink.js";

export class ConsoleTaskSink implements TaskSink {
  readonly kind = "console" as const;

  constructor(private readonly out: Writable = process.stdout) {}

  async push(task: TaskOut): Promise<{ externalId: string }> {
    this.out.write(`[task ${task.localId}] ${task.priority} ${task.type} — ${task.title}\n`);
    return { externalId: `console-${task.localId}` };
  }

  async notify(externalId: string, text: string): Promise<void> {
    this.out.write(`[notify ${externalId}] ${text}\n`);
  }

  async pullUpdates(_sinceIso: string): Promise<TaskUpdate[]> {
    return [];
  }
}
