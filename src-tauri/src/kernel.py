"""Ejecuta las celdas de un cuaderno: recibe y envía un mensaje JSON por línea."""
import ast
import asyncio
import base64
import builtins
import inspect
import io
import json
import linecache
import os
import re
import rlcompleter
import shlex
import signal
import subprocess
import sys
import threading
import time
import traceback
import types
import warnings

STREAM_LIMIT = 1_000_000
IGNORED_MAGICS = {"matplotlib", "load_ext", "autoreload", "config", "reload_ext"}

requests = os.fdopen(os.dup(0), "r", encoding="utf-8", newline="\n")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
# Lo que escriban las bibliotecas en C no debe mezclarse con los mensajes: sale por stderr.
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.dup2(2, 1)

lock = threading.RLock()
pending = []
written = 0


def send(message):
    line = json.dumps(message, ensure_ascii=True, default=str) + "\n"
    with lock:
        replies.write(line)
        replies.flush()


def flush_streams():
    with lock:
        chunks = pending[:]
        pending.clear()
        for name, parts in chunks:
            send({"type": "output", "output": {"output_type": "stream", "name": name, "text": "".join(parts)}})


class Stream(io.TextIOBase):
    encoding = "utf-8"

    def __init__(self, name):
        self.name = name

    def writable(self):
        return True

    def write(self, text):
        global written
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        with lock:
            if written > STREAM_LIMIT:
                return len(text)
            written += len(text)
            shown = text if written <= STREAM_LIMIT else "\n[salida truncada: demasiado larga]\n"
            if pending and pending[-1][0] == self.name:
                pending[-1][1].append(shown)
            else:
                pending.append((self.name, [shown]))
        return len(text)

    def flush(self):
        flush_streams()


def flush_often():
    while True:
        time.sleep(0.05)
        if pending:
            flush_streams()


def bundle(value):
    data = {}
    if not isinstance(value, type):
        try:
            found = value._repr_mimebundle_()
            data.update(found[0] if isinstance(found, tuple) else found)
        except Exception:
            pass
        for mime, method in (
            ("text/html", "_repr_html_"),
            ("text/markdown", "_repr_markdown_"),
            ("text/latex", "_repr_latex_"),
            ("image/svg+xml", "_repr_svg_"),
            ("image/png", "_repr_png_"),
            ("image/jpeg", "_repr_jpeg_"),
        ):
            try:
                found = getattr(value, method)()
            except Exception:
                continue
            if found is not None and mime not in data:
                data[mime] = base64.b64encode(found).decode() if isinstance(found, bytes) else found
    data.setdefault("text/plain", repr(value))
    return data


def display(*values, **_):
    flush_streams()
    for value in values:
        send({"type": "output", "output": {"output_type": "display_data", "data": bundle(value), "metadata": {}}})


def show_figures():
    pyplot = sys.modules.get("matplotlib.pyplot")
    if not pyplot:
        return
    for number in pyplot.get_fignums():
        png = io.BytesIO()
        pyplot.figure(number).savefig(png, format="png", bbox_inches="tight")
        data = {"image/png": base64.b64encode(png.getvalue()).decode(), "text/plain": "<Figure>"}
        send({"type": "output", "output": {"output_type": "display_data", "data": data, "metadata": {}}})
    pyplot.close("all")


def ask(prompt=""):
    flush_streams()
    send({"type": "input", "prompt": str(prompt)})
    while True:
        line = requests.readline()
        if not line:
            raise EOFError
        reply = json.loads(line)
        if reply["type"] == "input":
            print(f"{prompt}{reply['text']}")
            return reply["text"]
        if reply["type"] == "complete":
            send({"type": "matches", "matches": []})


def run_command(command, shell):
    process = subprocess.Popen(
        command, shell=shell, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace",
    )
    try:
        for line in process.stdout:
            sys.stdout.write(line)
        process.wait()
    except BaseException:
        process.kill()
        raise


def magic(mark, line):
    if mark == "!":
        return run_command(line, True)
    name, _, rest = line.partition(" ")
    if name == "pip":
        run_command([sys.executable, "-m", "pip", *shlex.split(rest)], False)
    elif name == "cd":
        os.chdir(os.path.expanduser(rest.strip()))
    elif name == "time":
        start = time.perf_counter()
        exec(rest, namespace)
        print(f"Tiempo: {time.perf_counter() - start:.3f} s")
    elif name not in IGNORED_MAGICS:
        raise NotImplementedError(f"La orden %{name} no está disponible en este editor")


def parse(code):
    try:
        return ast.parse(code)
    except SyntaxError:
        changed = re.sub(
            r"^([ \t]*)([!%])[ \t]*(\S.*)$",
            lambda m: f"{m[1]}__magic__({m[2]!r}, {m[3].rstrip()!r})",
            code,
            flags=re.MULTILINE,
        )
        if changed == code:
            raise
        return ast.parse(changed)


def evaluate(tree, name, mode):
    global loop
    code = compile(tree, name, mode, flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    result = eval(code, namespace)
    if code.co_flags & inspect.CO_COROUTINE:
        loop = loop or asyncio.new_event_loop()
        result = loop.run_until_complete(result)
    return result


def run(code, count):
    global written
    written = 0
    name = f"<celda {count}>"
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
    try:
        signal.signal(signal.SIGINT, signal.default_int_handler)
        if code.startswith("%%"):
            first, _, body = code.partition("\n")
            if first.strip() in ("%%bash", "%%sh"):
                run_command(body, True)
                return True
            if first.strip() != "%%time":
                raise NotImplementedError(f"La orden {first.strip()} no está disponible en este editor")
            start = time.perf_counter()
            tree = parse("\n" + body)
        else:
            start = None
            tree = parse(code)
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not code.rstrip().endswith(";"):
            last = ast.Expression(tree.body.pop().value)
        evaluate(tree, name, "exec")
        value = evaluate(last, name, "eval") if last else None
        if start is not None:
            print(f"Tiempo: {time.perf_counter() - start:.3f} s")
        flush_streams()
        if value is not None:
            namespace["_"] = value
            output = {"output_type": "execute_result", "data": bundle(value), "metadata": {}, "execution_count": count}
            send({"type": "output", "output": output})
        show_figures()
        return True
    except BaseException as error:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        flush_streams()
        frame = error.__traceback__
        while frame and not frame.tb_frame.f_code.co_filename.startswith("<celda"):
            frame = frame.tb_next
        send({"type": "output", "output": {
            "output_type": "error",
            "ename": type(error).__name__,
            "evalue": str(error),
            "traceback": "".join(traceback.format_exception(type(error), error, frame)).splitlines(),
        }})
        return False
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        flush_streams()


def complete(text):
    completer = rlcompleter.Completer(namespace)
    try:
        found = completer.attr_matches(text) if "." in text else completer.global_matches(text)
    except Exception:
        return []
    return sorted({match.rstrip("( ") for match in found})[:300]


signal.signal(signal.SIGINT, signal.SIG_IGN)
os.environ["MPLBACKEND"] = "agg"
warnings.filterwarnings("ignore", message=".*non-interactive.*")
loop = None
kernel_module = sys.modules["__main__"]
user_module = types.ModuleType("__main__")
sys.modules["__main__"] = user_module
namespace = user_module.__dict__
namespace.update(__builtins__=builtins, __magic__=magic, display=display)
builtins.input = ask
sys.argv = [""]
sys.stdout, sys.stderr = Stream("stdout"), Stream("stderr")
threading.Thread(target=flush_often, daemon=True).start()
send({"type": "ready", "version": sys.version.split()[0]})

executed = 0
for line in iter(requests.readline, ""):
    request = json.loads(line)
    if request["type"] == "run":
        executed += 1
        ok = run(request["code"], executed)
        send({"type": "done", "ok": ok, "count": executed})
    elif request["type"] == "complete":
        send({"type": "matches", "matches": complete(request["text"])})
