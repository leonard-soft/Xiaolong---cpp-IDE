import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BuildResult } from "./projectSettings";

export type TaskId = "configure" | "build" | "run" | "test";

export type TaskOutputEvent = {
  task: string;
  stream: "stdout" | "stderr";
  line: string;
};

export async function runTask(
  root: string,
  task: TaskId,
  extraArgs: string[] = [],
): Promise<BuildResult> {
  try {
    return await invoke<BuildResult>("project_task_run", { root, task, extraArgs });
  } catch (err) {
    return { ok: false, command: task, output: String(err) };
  }
}

export async function onTaskOutput(handler: (event: TaskOutputEvent) => void): Promise<UnlistenFn> {
  return await listen<TaskOutputEvent>("task://output", (event) => handler(event.payload));
}
