"""Ejecuta las celdas de un cuaderno: recibe y envía un mensaje JSON por línea."""
import ast
import asyncio
import base64
import builtins
import importlib.machinery
import importlib.util
import inspect
import io
import json
import linecache
import queue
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


def display(*values, raw=False, **_):
    flush_streams()
    for value in values:
        data = value if raw else bundle(value)
        send({"type": "output", "output": {"output_type": "display_data", "data": data, "metadata": {}}})


def clear_output(wait=False):
    flush_streams()
    send({"type": "clear", "wait": wait})


def rich(mime):
    """Clase como las de IPython.display: guarda contenido de un tipo concreto."""
    class Rich:
        def __init__(self, data=None, url=None, filename=None, **_):
            if filename or isinstance(data, os.PathLike):
                with open(filename or data, "rb" if mime.startswith("image/p") else "r") as file:
                    data = file.read()
            self.data = data

        def _repr_mimebundle_(self, **_):
            data = base64.b64encode(self.data).decode() if isinstance(self.data, bytes) else self.data
            return {mime: data, "text/plain": "<contenido>"}

    return Rich


def publish_display_data(data, metadata=None, source=None, **_):
    display(data, raw=True)


def show_bokeh(figure, state, handle):
    # Página completa: cada resultado va aislado y no comparte la biblioteca con los demás.
    from bokeh.embed import file_html
    from bokeh.resources import CDN
    display({"text/html": file_html(figure, CDN), "text/plain": repr(figure)}, raw=True)


def adapt(module):
    if module.__name__ == "IPython.core.display_functions":
        module.display, module.clear_output, module.publish_display_data = display, clear_output, publish_display_data
    else:
        module.load_notebook, module.show_doc = lambda *_: None, show_bokeh


class DisplayFinder:
    """Hace que las bibliotecas muestren aquí sus resultados, sin necesitar IPython ni nbformat."""

    stubs = ("IPython", "IPython.display", "nbformat")
    adapted = ("IPython.core.display_functions", "bokeh.io.notebook")

    def find_spec(self, name, path=None, target=None):
        if name not in self.stubs + self.adapted:
            return None
        sys.meta_path.remove(self)
        try:
            spec = importlib.util.find_spec(name)
        except ModuleNotFoundError:
            spec = None
        finally:
            sys.meta_path.insert(0, self)
        if spec is None and name in self.stubs:
            return importlib.machinery.ModuleSpec(name, self, is_package=name == "IPython")
        if spec and name in self.adapted:
            run_module = spec.loader.exec_module

            def exec_module(module):
                run_module(module)
                adapt(module)

            spec.loader.exec_module = exec_module
        return spec

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        if module.__name__ == "nbformat":
            module.__version__ = "5.0.0"
        elif module.__name__ == "IPython":
            module.get_ipython = lambda: None
            module.version_info, module.__version__ = (8, 0, 0), "8.0.0"
        else:
            module.display, module.clear_output, module.publish_display_data = display, clear_output, publish_display_data
            for name, mime in (("HTML", "text/html"), ("Markdown", "text/markdown"), ("SVG", "image/svg+xml"), ("Image", "image/png"), ("Latex", "text/latex")):
                setattr(module, name, rich(mime))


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


def interrupt():
    """Para Windows, donde el IDE no puede enviar la señal desde fuera."""
    if process := child:
        process.kill()
    if hasattr(signal, "pthread_kill"):
        signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)
    else:
        signal.raise_signal(signal.SIGINT)


def read_requests():
    for line in iter(requests.readline, ""):
        request = json.loads(line)
        if request["type"] == "interrupt":
            interrupt()
        else:
            (typed if request["type"] == "input" else waiting).put(request)
    typed.put(None)
    waiting.put(None)


def take(source):
    # En tramos: en Windows una espera sin límite no se puede interrumpir.
    while True:
        try:
            return source.get(timeout=0.2)
        except queue.Empty:
            continue


def ask(prompt=""):
    flush_streams()
    send({"type": "input", "prompt": str(prompt)})
    reply = take(typed)
    if reply is None:
        raise EOFError
    print(f"{prompt}{reply['text']}")
    return reply["text"]


def run_command(command, shell):
    global child
    process = child = subprocess.Popen(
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
    finally:
        child = None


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
# Plotly entrega cada gráfico como una página completa, sin necesitar Jupyter.
os.environ.setdefault("PLOTLY_RENDERER", "colab")
sys.meta_path.insert(0, DisplayFinder())
typed, waiting = queue.SimpleQueue(), queue.SimpleQueue()
child = None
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
threading.Thread(target=read_requests, daemon=True).start()
send({"type": "ready", "version": sys.version.split()[0]})

executed = 0
while (request := take(waiting)) is not None:
    if request["type"] == "run":
        executed += 1
        ok = run(request["code"], executed)
        send({"type": "done", "ok": ok, "count": executed})
    elif request["type"] == "complete":
        send({"type": "matches", "matches": complete(request["text"])})
