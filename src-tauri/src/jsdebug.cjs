// Depurador de Node.js: un hilo aparte controla el programa y habla con el IDE por un socket
// (Debug Adapter Protocol). Se carga con --require antes que el archivo que se depura.
const { Session } = require("node:inspector");
const { connect } = require("node:net");
const { realpathSync } = require("node:fs");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { isMainThread, Worker, workerData } = require("node:worker_threads");

const START = 0, EXITED = 1, CODE = 2;

if (isMainThread && process.env.XIAOLONG_PORT) {
  const flags = new Int32Array(new SharedArrayBuffer(12));
  const { XIAOLONG_PORT: port, XIAOLONG_TOKEN: token } = process.env;
  // Los procesos que lance el programa no deben conectarse también.
  delete process.env.XIAOLONG_PORT;
  delete process.env.XIAOLONG_TOKEN;
  const worker = new Worker(__filename, { workerData: { xiaolong: true, port: Number(port), token, flags }, execArgv: [] });
  worker.on("error", (error) => console.error("Depurador:", error));
  worker.unref();
  // Espera en tramos cortos: V8 necesita que el hilo despierte para atender al depurador.
  while (!Atomics.load(flags, START)) Atomics.wait(flags, START, 0, 5);
  process.on("exit", (code) => {
    Atomics.store(flags, CODE, code);
    Atomics.store(flags, EXITED, 1);
    Atomics.notify(flags, EXITED);
    Atomics.wait(flags, EXITED, 1, 1000);
  });
} else if (workerData?.xiaolong) {
  debug(workerData);
}

function debug({ port, token, flags }) {
  const socket = connect(port, "127.0.0.1");
  const session = new Session();
  session.connectToMainThread();
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    session.post(method, params, (error, result) => (error ? reject(new Error(error.message)) : resolve(result)));
  });
  const send = (message, done) => {
    const data = Buffer.from(JSON.stringify(message));
    socket.write(`Content-Length: ${data.length}\r\n\r\n`);
    socket.write(data, done);
  };
  const event = (name, body = {}, done) => send({ type: "event", event: name, body }, done);

  // Node no siempre despierta a este hilo cuando el programa contesta.
  setInterval(() => {}, 20);

  let frames = [];
  let references = [];
  let nextId = 1;
  const breakpoints = new Map(); // archivo: ids de V8
  const ids = new Map(); // id de V8: id para el IDE
  const paths = new Map(); // URL: ruta con la que la conoce el IDE

  const reference = (value) => references.push(value);
  const pathOf = (url) => paths.get(url) ?? (url.startsWith("file:") ? fileURLToPath(url) : undefined);
  const describe = (name, value, isGetter) => {
    if (!value) return { name, value: isGetter ? "(se calcula al leerlo)" : "(sin inicializar)", variablesReference: 0 };
    const text = value.type === "string" ? JSON.stringify(value.value) : value.type === "function"
      ? `${value.description.split("\n")[0].slice(0, 100)}` : value.description ?? value.unserializableValue ?? String(value.value ?? value.type);
    return { name, value: text.slice(0, 400), type: value.type, variablesReference: value.objectId && value.type !== "function" ? reference(value.objectId) : 0 };
  };

  session.on("Debugger.breakpointResolved", ({ params }) => {
    if (ids.has(params.breakpointId)) event("breakpoint", { reason: "changed", breakpoint: { id: ids.get(params.breakpointId), verified: true } });
  });
  session.on("Debugger.paused", ({ params }) => {
    frames = params.callFrames;
    references = [];
    const failed = params.reason === "exception" || params.reason === "promiseRejection";
    const reason = failed ? "exception" : params.hitBreakpoints?.length ? "breakpoint" : pausing ? "pause" : "step";
    pausing = false;
    event("stopped", { reason, threadId: 1, text: failed ? String(params.data?.description ?? params.data?.value ?? "error").split("\n")[0] : undefined });
  });
  session.on("Debugger.resumed", () => { frames = []; });
  let pausing = false;

  const handlers = {
    initialize: async () => {
      await cdp("Runtime.enable");
      await cdp("Debugger.enable");
      await cdp("Debugger.setBlackboxPatterns", { patterns: ["^node:", "/node_modules/"] });
      await cdp("Debugger.setPauseOnExceptions", { state: "uncaught" });
      setImmediate(() => event("initialized"));
    },
    launch: async () => {},
    configurationDone: async () => { Atomics.store(flags, START, 1); Atomics.notify(flags, START); },
    setBreakpoints: async ({ source, breakpoints: wanted = [] }) => {
      for (const id of breakpoints.get(source.path) ?? []) { ids.delete(id); await cdp("Debugger.removeBreakpoint", { breakpointId: id }); }
      const url = pathToFileURL(realpathSync(source.path)).href;
      paths.set(url, source.path);
      const placed = [];
      const results = [];
      for (const { line, condition } of wanted) {
        try {
          if (condition) new Function(`return (${condition}\n)`);
          const { breakpointId, locations } = await cdp("Debugger.setBreakpointByUrl", { url, lineNumber: line - 1, condition });
          placed.push(breakpointId);
          ids.set(breakpointId, nextId);
          results.push({ id: nextId++, verified: locations.length > 0 });
        } catch (error) {
          results.push({ verified: false, message: error.message });
        }
      }
      breakpoints.set(source.path, placed);
      return { breakpoints: results };
    },
    threads: async () => ({ threads: [{ id: 1, name: "principal" }] }),
    stackTrace: async () => ({
      stackFrames: frames.map((frame, id) => ({
        id, name: frame.functionName || "(anónima)", line: frame.location.lineNumber + 1, column: (frame.location.columnNumber ?? 0) + 1,
        source: { path: pathOf(frame.url) },
      })),
    }),
    scopes: async ({ frameId }) => ({
      scopes: frames[frameId].scopeChain.filter(({ type }) => type !== "global")
        .map(({ type, object }) => ({ name: type, variablesReference: reference(object.objectId) })),
    }),
    variables: async ({ variablesReference, start = 0, count }) => {
      const { result } = await cdp("Runtime.getProperties", { objectId: references[variablesReference - 1], ownProperties: true, generatePreview: false });
      const names = new Set(result.map(({ name }) => name));
      const wrapper = ["exports", "require", "module", "__filename", "__dirname"];
      const hidden = new Set(["__proto__", ...(wrapper.every((name) => names.has(name)) ? wrapper : [])]);
      const visible = result.filter(({ name, enumerable }) => !hidden.has(name) && (enumerable || name !== "length"));
      return { variables: visible.slice(start, count === undefined ? undefined : start + count).map(({ name, value, get }) => describe(name, value, Boolean(get))) };
    },
    evaluate: async ({ expression, frameId }) => {
      const { result, exceptionDetails } = await cdp("Debugger.evaluateOnCallFrame", { callFrameId: frames[frameId].callFrameId, expression });
      if (exceptionDetails) throw new Error(String(result.description ?? result.value).split("\n")[0]);
      const { value, ...rest } = describe("", result);
      return { ...rest, value, result: value };
    },
    pause: async () => { pausing = true; await cdp("Debugger.pause"); },
    continue: async () => { await cdp("Debugger.resume"); },
    next: async () => { await cdp("Debugger.stepOver"); },
    stepIn: async () => { await cdp("Debugger.stepInto"); },
    stepOut: async () => { await cdp("Debugger.stepOut"); },
  };

  const handle = async (request) => {
    const reply = { type: "response", request_seq: request.seq, command: request.command };
    try {
      const handler = handlers[request.command];
      if (!handler) throw new Error(`petición desconocida: ${request.command}`);
      send({ ...reply, success: true, body: (await handler(request.arguments ?? {})) ?? {} });
    } catch (error) {
      send({ ...reply, success: false, message: error.message, body: {} });
    }
  };

  let buffer = Buffer.alloc(0);
  socket.write(`${token}\n`);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/content-length:\s*(\d+)/i.exec(buffer.toString("latin1", 0, end))?.[1]);
      if (buffer.length < end + 4 + length) return;
      void handle(JSON.parse(buffer.toString("utf8", end + 4, end + 4 + length)));
      buffer = buffer.subarray(end + 4 + length);
    }
  });
  socket.on("error", () => process.exit());

  void Atomics.waitAsync(flags, EXITED, 0).value.then(() => {
    event("exited", { exitCode: Atomics.load(flags, CODE) });
    event("terminated", {}, () => { Atomics.store(flags, EXITED, 2); Atomics.notify(flags, EXITED); });
  });
}
