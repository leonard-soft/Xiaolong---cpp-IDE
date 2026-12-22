"""Depurador de Python: ejecuta el archivo y habla con el IDE por un socket (Debug Adapter Protocol)."""
import atexit
import inspect
import json
import opcode
import os
import queue
import reprlib
import socket
import sys
import sysconfig
import threading
import traceback
import types

channel = socket.create_connection(("127.0.0.1", int(os.environ.pop("XIAOLONG_PORT"))))
channel.sendall(os.environ.pop("XIAOLONG_TOKEN").encode() + b"\n")
incoming = channel.makefile("rb")
write_lock = threading.Lock()

TRACER = "<string>"
LIBRARIES = tuple({os.path.normcase(os.path.realpath(sysconfig.get_path(name))) + os.sep for name in ("stdlib", "platstdlib", "purelib", "platlib")})
shorten = reprlib.Repr()
shorten.maxstring = shorten.maxother = 200
shorten.maxlist = shorten.maxtuple = shorten.maxset = shorten.maxdict = 8

started = threading.Event()
stop_lock = threading.Lock()
commands = queue.SimpleQueue()
breakpoints = {}  # ruta real: {línea: condición compilada o None}
shown_paths = {}  # ruta real: ruta con la que la conoce el IDE
step = None  # (modo, marco, hilo)
pause = False
stopped_thread = None
frames = []
references = []
exit_code = 0
real_paths = {}


def send(message):
    data = json.dumps(message, default=str).encode()
    try:
        with write_lock:
            channel.sendall(b"Content-Length: %d\r\n\r\n" % len(data) + data)
    except OSError:
        pass


def event(name, **body):
    send({"type": "event", "event": name, "body": body})


def respond(request, body=None, error=None):
    send({"type": "response", "request_seq": request["seq"], "command": request["command"],
          "success": error is None, "message": error, "body": body or {}})


def read_messages():
    while True:
        length = 0
        while (line := incoming.readline().strip()):
            name, _, value = line.partition(b":")
            if name.lower() == b"content-length":
                length = int(value)
        if not length:
            return
        yield json.loads(incoming.read(length))


def real(path):
    if path not in real_paths:
        real_paths[path] = os.path.normcase(os.path.realpath(path))
    return real_paths[path]


def is_user_code(frame):
    name = frame.f_code.co_filename
    return not name.startswith("<") and not real(name).startswith(LIBRARIES)


def user_caller(frame):
    frame = frame.f_back
    while frame and not is_user_code(frame):
        frame = frame.f_back
    return frame


def executable_lines(path):
    def visit(code):
        lines.update(line for _, _, line in code.co_lines() if line)
        for constant in code.co_consts:
            if isinstance(constant, types.CodeType):
                visit(constant)

    lines = set()
    with open(path, "rb") as file:
        visit(compile(file.read(), path, "exec"))
    return sorted(lines)


def watch_running_frames():
    """Los marcos que ya estaban en marcha sin vigilar también deben poder detenerse."""
    for thread, frame in sys._current_frames().items():
        if thread == threading.get_ident():
            continue
        while frame:
            if is_user_code(frame):
                frame.f_trace = trace_lines
            frame = frame.f_back


def set_breakpoints(request):
    arguments = request["arguments"]
    path = arguments["source"]["path"]
    shown_paths[real(path)] = path
    try:
        lines = executable_lines(path)
    except (OSError, SyntaxError, ValueError):
        lines = []
    found, results = {}, []
    for index, wanted in enumerate(arguments.get("breakpoints", []), request["seq"] * 1000):
        line = next((line for line in lines if line >= wanted["line"]), None)
        if line is None:
            results.append({"id": index, "verified": False, "message": "sin código"})
            continue
        try:
            condition = compile(wanted["condition"], "<condición>", "eval") if wanted.get("condition") else None
        except SyntaxError as error:
            results.append({"verified": False, "message": str(error)})
            continue
        found[line] = condition
        results.append({"id": index, "verified": True, "line": line})
    breakpoints[real(path)] = found
    watch_running_frames()
    respond(request, {"breakpoints": results})


def serve():
    """Atiende lo que no depende de que el programa esté detenido; el resto lo hace el hilo parado."""
    global pause
    for request in read_messages():
        command = request["command"]
        if command == "initialize":
            respond(request, {"supportsConfigurationDoneRequest": True})
            event("initialized")
        elif command == "launch":
            respond(request)
        elif command == "configurationDone":
            respond(request)
            started.set()
        elif command == "setBreakpoints":
            set_breakpoints(request)
        elif command == "threads":
            respond(request, {"threads": [{"id": t.ident, "name": t.name} for t in threading.enumerate() if t is not reader]})
        elif command == "pause":
            pause = True
            watch_running_frames()
            respond(request)
        elif stopped_thread is None:
            respond(request, error="El programa no está detenido")
        else:
            commands.put(request)
    os._exit(1)


def matches(condition, frame):
    if condition is None:
        return True
    try:
        return bool(eval(condition, frame.f_globals, frame.f_locals))
    except Exception:
        # Una condición que falla detiene el programa: mejor que ignorar el breakpoint.
        return True


def trace_calls(frame, kind, _):
    if kind != "call" or not is_user_code(frame):
        return None
    if pause or breakpoints.get(real(frame.f_code.co_filename)):
        return trace_lines
    if step and step[0] == "stepIn" and step[2] == threading.get_ident():
        return trace_lines
    return None


def trace_lines(frame, kind, _):
    global step
    here = threading.get_ident()
    if kind == "line":
        found = breakpoints.get(real(frame.f_code.co_filename), {})
        if frame.f_lineno in found and matches(found[frame.f_lineno], frame):
            stop("breakpoint", frame)
        elif pause:
            stop("pause", frame)
        elif step and step[2] == here and (step[0] == "stepIn" or step[0] == "next" and step[1] is frame):
            stop("step", frame)
    elif kind == "return" and step and step[2] == here and (step[0] == "stepIn" or step[1] is frame):
        code = frame.f_code
        suspended = code.co_flags & (inspect.CO_GENERATOR | inspect.CO_COROUTINE | inspect.CO_ASYNC_GENERATOR) \
            and opcode.opname[code.co_code[frame.f_lasti]] in ("YIELD_VALUE", "INSTRUMENTED_YIELD_VALUE", "YIELD_FROM")
        if step[0] == "stepIn" or not suspended:
            caller = user_caller(frame)
            if caller:
                caller.f_trace = trace_lines
                step = ("stepIn" if step[0] == "stepIn" else "next", caller, here)
            else:
                step = None
    return trace_lines


def stop(reason, frame, text=None, stack=None):
    """Detiene este hilo y responde al IDE hasta que pida seguir."""
    global step, pause, stopped_thread, frames
    with stop_lock:
        step, pause = None, False
        frames = stack or []
        while frame and stack is None:
            if frame.f_code.co_filename != TRACER:
                frames.append((frame, frame.f_lineno))
            frame = frame.f_back
        references.clear()
        sys.stdout.flush()
        stopped_thread = threading.get_ident()
        event("stopped", reason=reason, threadId=stopped_thread, text=text, allThreadsStopped=False)
        while True:
            request = commands.get()
            command = request["command"]
            if command in ("continue", "next", "stepIn", "stepOut"):
                if command != "continue" and stack is None:
                    current = frames[0][0]
                    step = (command, current, stopped_thread)
                    current.f_trace = trace_lines
                stopped_thread = None
                respond(request)
                return
            try:
                respond(request, answer(command, request.get("arguments", {})))
            except Exception as error:
                respond(request, error=f"{type(error).__name__}: {error}")


def reference(value):
    references.append(value)
    return len(references)


def children(value):
    if isinstance(value, dict):
        return [(repr(key), item) for key, item in list(value.items())]
    if isinstance(value, (list, tuple, set, frozenset)):
        return [(str(index), item) for index, item in enumerate(value)]
    fields = dict(getattr(value, "__dict__", {}))
    for kind in type(value).__mro__:
        slots = getattr(kind, "__slots__", ())
        for name in (slots,) if isinstance(slots, str) else slots:
            if hasattr(value, name):
                fields.setdefault(name, getattr(value, name))
    return [(name, item) for name, item in fields.items() if not name.startswith("__")]


def describe(name, value):
    try:
        text = shorten.repr(value)
    except Exception as error:
        text = f"<{type(value).__name__}: {error}>"
    plain = value is None or isinstance(value, (str, bytes, int, float, complex, type, types.ModuleType, types.FunctionType, types.BuiltinFunctionType))
    try:
        expandable = not plain and bool(children(value))
    except Exception:
        expandable = False
    result = {"name": name, "value": text, "type": type(value).__name__, "variablesReference": reference(value) if expandable else 0}
    if expandable and isinstance(value, (list, tuple, set, frozenset, dict)):
        result["indexedVariables"] = len(value)
    return result


class Scope(dict):
    """Variables de un marco, para distinguirlas de un diccionario del programa."""


def answer(command, arguments):
    if command == "stackTrace":
        stack = frames
        if arguments["threadId"] != stopped_thread:
            stack, frame = [], sys._current_frames().get(arguments["threadId"])
            while frame:
                stack.append((frame, frame.f_lineno))
                frame = frame.f_back
        base = 0
        if stack is not frames:
            base = len(frames)
            frames.extend(stack)
        return {"stackFrames": [
            {"id": base + index, "name": frame.f_code.co_name, "line": line or 0, "column": 1,
             "source": {"path": shown_paths.get(real(frame.f_code.co_filename), frame.f_code.co_filename)} if is_user_code(frame) else {}}
            for index, (frame, line) in enumerate(stack)
        ]}
    if command == "scopes":
        frame = frames[arguments["frameId"]][0]
        visible = Scope((name, value) for name, value in frame.f_locals.items()
                        if not name.startswith("__") and not (frame.f_locals is frame.f_globals and isinstance(value, types.ModuleType)))
        return {"scopes": [{"name": "Locals", "variablesReference": reference(visible)}]}
    if command == "variables":
        value = references[arguments["variablesReference"] - 1]
        found = list(value.items()) if isinstance(value, Scope) else children(value)
        start = arguments.get("start", 0)
        found = found[start:start + arguments.get("count", 101)] if len(found) > 101 or start else found
        return {"variables": [describe(name, item) for name, item in found]}
    if command == "evaluate":
        frame = frames[arguments["frameId"]][0]
        value = describe("", eval(arguments["expression"], frame.f_globals, frame.f_locals))
        return {**value, "result": value["value"]}
    raise ValueError(f"petición desconocida: {command}")


def finish():
    try:
        sys.stdout.flush()
    except Exception:
        pass
    event("exited", exitCode=exit_code)
    event("terminated")


def end_tracing():
    global channel
    sys.settrace(None)
    threading.settrace(None)
    atexit.unregister(finish)


def main():
    global exit_code
    path = sys.argv[1]
    sys.argv = sys.argv[1:]
    sys.path[0] = os.path.dirname(path)
    module = types.ModuleType("__main__")
    module.__file__ = path
    module.__builtins__ = __builtins__
    started.wait()
    sys.modules["__main__"] = module
    try:
        with open(path, "rb") as file:
            code = compile(file.read(), path, "exec")
        threading.settrace(trace_calls)
        sys.settrace(trace_calls)
        exec(code, module.__dict__)
    except SystemExit as error:
        sys.settrace(None)
        exit_code = error.code if isinstance(error.code, int) else 0 if error.code is None else 1
        raise
    except BaseException as error:
        sys.settrace(None)
        exit_code = 1
        entry, stack = error.__traceback__, []
        while entry:
            if entry.tb_frame.f_code.co_filename != TRACER:
                stack.insert(0, (entry.tb_frame, entry.tb_lineno))
            entry = entry.tb_next
        trace = error.__traceback__.tb_next
        traceback.print_exception(type(error), error, trace)
        if stack:
            stop("exception", None, f"{type(error).__name__}: {error}", stack)
        sys.exit(1)
    finally:
        sys.settrace(None)


reader = threading.Thread(target=serve, daemon=True)
reader.start()
atexit.register(finish)
if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=end_tracing)
main()
