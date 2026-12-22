import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BuildResult, TaskId } from "./projectSettings";

export type { TaskId } from "./projectSettings";

export type TaskOutputEvent = {
  task: string;
  stream: "stdout" | "stderr";
  /** Fragmento de salida tal cual llega; puede contener varias líneas o una a medias. */
  text: string;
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

/** Envía texto a la entrada estándar de la tarea; `null` la cierra (EOF). */
export async function sendTaskInput(text: string | null): Promise<void> {
  await invoke("project_task_input", { text });
}

export async function stopTask(): Promise<void> {
  await invoke("project_task_stop");
}

export async function onTaskOutput(handler: (event: TaskOutputEvent) => void): Promise<UnlistenFn> {
  return await listen<TaskOutputEvent>("task://output", (event) => handler(event.payload));
}
