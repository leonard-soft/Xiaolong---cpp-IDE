import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { basename, pickFolder } from "./workspace";

type Session = { login: string | null; device_flow: boolean; saved: boolean };
type DeviceCode = { attempt: number; user_code: string; device_code: string; interval: number; expires_in: number };
export type GithubRepo = { name: string; private: boolean; clone_url: string };

export type GithubHost = {
  setStatus(message: string): void;
  pickRepo(repos: GithubRepo[], onPick: (repo: GithubRepo) => void): void;
  openFolder(path: string): Promise<void>;
};

const DEVICE_URL = "https://github.com/login/device";
const NEW_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo,workflow&description=IDE%20C%2B%2B";

/** Cuenta de GitHub del panel Git; el token nunca llega a la interfaz después de conectarse. */
export class GithubAccount {
  private session: Session | null = null;
  private code: DeviceCode | null = null;
  private tokenForm = false;
  private busy = false;

  constructor(private panel: HTMLElement, private host: GithubHost) {
    const on = (id: string, fn: () => void) => this.get(id).addEventListener("click", fn);
    on("#btn-github-connect", () => void this.connect());
    on("#btn-github-open", () => void this.openGithub());
    on("#btn-github-cancel", () => this.cancel());
    on("#btn-github-show-token", () => { this.tokenForm = true; this.render(); this.get("#github-token").focus(); });
    on("#btn-github-new-token", () => void this.run(() => openUrl(NEW_TOKEN_URL)));
    on("#btn-github-clone", () => void this.clone());
    on("#btn-github-sign-out", () => void this.signOut());
    this.get("#github-token-form").addEventListener("submit", (e) => { e.preventDefault(); void this.useToken(); });
  }

  private get<T extends HTMLElement>(selector: string): T { return this.panel.querySelector<T>(selector)!; }

  /** Lee la cuenta guardada la primera vez que se abre el panel: el llavero puede pedir desbloqueo. */
  async load(): Promise<void> {
    if (this.session) return;
    await this.run(async () => { this.session = await invoke<Session>("github_session"); });
  }

  private render(): void {
    const session = this.session;
    const show = (id: string, visible: boolean) => this.get(id).classList.toggle("hidden", !visible);
    const signedOut = session !== null && session.login === null;
    const useToken = this.tokenForm || !session?.device_flow;
    show("#github-signed-out", signedOut && !this.code);
    show("#github-waiting", signedOut && this.code !== null);
    show("#github-signed-in", !!session?.login);
    show("#btn-github-connect", !!session?.device_flow);
    show("#btn-github-show-token", !useToken);
    show("#github-token-form", useToken);
    this.get("#github-code").textContent = this.code?.user_code ?? "";
    this.get("#github-login").textContent = session?.login ?? "";
    for (const id of ["#btn-github-connect", "#btn-github-token", "#btn-github-clone", "#btn-github-sign-out"]) {
      this.get<HTMLButtonElement>(id).disabled = this.busy;
    }
  }

  private showError(message: string): void {
    const error = this.get("#github-error");
    error.textContent = message;
    error.classList.toggle("hidden", !message);
  }

  private async run(operation: () => Promise<unknown>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.showError("");
    this.render();
    try {
      await operation();
    } catch (err) {
      this.showError(String(err));
      this.host.setStatus("GitHub: la operación falló; revisa el panel Git");
    }
    this.busy = false;
    this.render();
  }

  private signedIn(session: Session): void {
    this.session = session;
    this.tokenForm = false;
    this.host.setStatus(session.saved
      ? `Conectado a GitHub como ${session.login}`
      : `Conectado a GitHub como ${session.login} hasta cerrar el IDE: no hay un llavero donde guardar la cuenta`);
  }

  private async connect(): Promise<void> {
    await this.run(async () => { this.code = await invoke<DeviceCode>("github_device_start"); });
    const code = this.code;
    if (!code) return;
    this.get("#btn-github-open").focus();
    try {
      const session = await invoke<Session>("github_device_wait", {
        attempt: code.attempt, deviceCode: code.device_code, interval: code.interval, expiresIn: code.expires_in,
      });
      if (this.code !== code) return;
      this.signedIn(session);
    } catch (err) {
      if (this.code !== code) return;
      this.showError(String(err));
    }
    this.code = null;
    this.render();
  }

  private async openGithub(): Promise<void> {
    if (!this.code) return;
    // Sin portapapeles el código sigue a la vista para escribirlo a mano.
    await navigator.clipboard.writeText(this.code.user_code).catch(() => {});
    await this.run(() => openUrl(DEVICE_URL));
  }

  private cancel(): void {
    this.code = null;
    void invoke("github_device_cancel");
    this.render();
    this.get("#btn-github-connect").focus();
  }

  private async useToken(): Promise<void> {
    const input = this.get<HTMLInputElement>("#github-token");
    const token = input.value;
    await this.run(async () => {
      this.signedIn(await invoke<Session>("github_use_token", { token }));
      input.value = "";
    });
  }

  private async signOut(): Promise<void> {
    await this.run(async () => {
      await invoke("github_sign_out");
      this.session = { ...this.session!, login: null };
      this.host.setStatus("Cuenta de GitHub desconectada");
    });
  }

  async clone(): Promise<void> {
    await this.load();
    if (!this.session?.login) { this.host.setStatus("Conéctate a GitHub en el panel Git para clonar"); return; }
    await this.run(async () => {
      this.host.setStatus("Leyendo tus repositorios…");
      const repos = await invoke<GithubRepo[]>("github_repos");
      this.host.setStatus(repos.length > 0 ? "Elige el repositorio que quieres clonar" : "Tu cuenta no tiene repositorios");
      if (repos.length > 0) this.host.pickRepo(repos, (repo) => void this.cloneRepo(repo));
    });
  }

  private async cloneRepo(repo: GithubRepo): Promise<void> {
    await this.run(async () => {
      const parent = await pickFolder(`Dónde clonar ${repo.name}`);
      if (!parent) return;
      this.host.setStatus(`Clonando ${repo.name}…`);
      const path = await invoke<string>("git_clone", { url: repo.clone_url, parent });
      await this.host.openFolder(path);
      this.host.setStatus(`Repositorio clonado: ${basename(path)}`);
    });
  }
}
