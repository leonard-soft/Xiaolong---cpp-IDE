import { invoke } from "@tauri-apps/api/core";

export type ProjectTargetKind = "executable" | "library";

export type ProjectTarget = {
  name: string;
  sources: string[];
  kind: ProjectTargetKind;
  output: string;
};

/** Comando vacío = modo automático generado desde compilador/flags/targets. */
export type ProjectTask = { command: string };

export type ProjectTasks = {
  configure: ProjectTask;
  build: ProjectTask;
  run: ProjectTask;
  test: ProjectTask;
};

export type ProjectSettings = {
  name: string;
  compiler: string;
  standard: string;
  build_type: string;
  flags: string[];
  include_dirs: string[];
  source_dir: string;
  build_dir: string;
  binary_dir: string;
  targets: ProjectTarget[];
  export_compile_commands: boolean;
  use_cmake: boolean;
  tasks: ProjectTasks;
};

export type BuildResult = { ok: boolean; command: string; output: string };

export type CmakeStatus = {
  exists: boolean;
  needs_update: boolean;
  reasons: string[];
  generated: string;
};

export type ConfigFormat = "json" | "toml";

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  name: "project",
  compiler: "g++",
  standard: "c++17",
  build_type: "Debug",
  flags: ["-Wall", "-Wextra"],
  include_dirs: ["include"],
  source_dir: "src",
  build_dir: "build",
  binary_dir: "bin",
  targets: [{ name: "project", sources: ["*.cpp", "*.cc"], kind: "executable", output: "" }],
  export_compile_commands: true,
  use_cmake: false,
  tasks: {
    configure: { command: "" },
    build: { command: "" },
    run: { command: "" },
    test: { command: "" },
  },
};

export async function loadProjectSettings(root: string): Promise<ProjectSettings | null> {
  try {
    const settings = await invoke<ProjectSettings | null>("project_settings_load", { root });
    if (!settings) return null;
    return {
      ...DEFAULT_PROJECT_SETTINGS,
      ...settings,
      tasks: { ...DEFAULT_PROJECT_SETTINGS.tasks, ...(settings.tasks ?? {}) },
    };
  } catch {
    return null;
  }
}

export async function saveProjectSettings(
  root: string,
  settings: ProjectSettings,
  format: ConfigFormat,
): Promise<string> {
  return await invoke<string>("project_settings_save", { root, settings, format });
}

export async function createCmakeProject(
  root: string,
  settings: ProjectSettings,
  format: ConfigFormat,
  extras: string[],
): Promise<string> {
  return await invoke<string>("project_create_cmake", { root, settings, format, extras });
}

export async function cmakeStatus(root: string): Promise<CmakeStatus | null> {
  try {
    return await invoke<CmakeStatus | null>("project_cmake_status", { root });
  } catch {
    return null;
  }
}

export async function reconfigureCmake(
  root: string,
  settings?: ProjectSettings,
  format: ConfigFormat = "json",
): Promise<string> {
  return await invoke<string>("project_reconfigure_cmake", { root, settings: settings ?? null, format });
}

export async function newProject(
  parent: string,
  name: string,
  settings: ProjectSettings,
  format: ConfigFormat,
  extras: string[],
): Promise<string> {
  return await invoke<string>("project_new", { parent, name, settings, format, extras });
}

export async function buildProject(root: string, targetName?: string): Promise<BuildResult> {
  try {
    return await invoke<BuildResult>("project_build", { root, targetName: targetName ?? null });
  } catch (err) {
    return { ok: false, command: "build", output: String(err) };
  }
}

export async function runProject(
  root: string,
  args?: string[],
  targetName?: string,
): Promise<BuildResult> {
  try {
    return await invoke<BuildResult>("project_run", { root, args: args ?? [], targetName: targetName ?? null });
  } catch (err) {
    return { ok: false, command: "run", output: String(err) };
  }
}

export async function cleanProject(root: string): Promise<BuildResult> {
  try {
    return await invoke<BuildResult>("project_clean", { root });
  } catch (err) {
    return { ok: false, command: "clean", output: String(err) };
  }
}

/** Convierte una lista separada por comas, espacios o saltos de línea en array. */
export function splitList(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatList(values: string[]): string {
  return values.join(" ");
}
