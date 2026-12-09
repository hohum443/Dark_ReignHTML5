"""Play the packaged web game from this folder: serve app/ to this computer only, open it in its own Edge window and
stop when that window is closed. tools/install_local.py puts a copy of this file next to app/.
Saved games live in the browser profile in profile/, so keep that folder and the port number."""
import ctypes, http.server, os, shutil, subprocess, sys, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = 8737
URL = 'http://localhost:%d/' % PORT
PROFILE = os.path.join(HERE, 'profile')


class Handler(http.server.SimpleHTTPRequestHandler):
    # fixed types: the Windows registry can give .js or .wasm a type the browser refuses
    extensions_map = {'.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm',
                      '.json': 'application/json', '': 'application/octet-stream'}

    def __init__(self, *a, **k):
        super().__init__(*a, directory=os.path.join(HERE, 'app'), **k)

    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        # the data pieces are already on this disk and the page keeps its own unpacked copy: no third copy in the HTTP cache
        self.send_header('Cache-Control', 'no-store' if '/data/' in self.path else 'no-cache')
        super().end_headers()

    def log_message(self, *a):   # pythonw has no console to write to
        pass


class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = False   # on Windows it would let two servers share the port

    def handle_error(self, request, client_address):
        pass


def message(text):
    ctypes.windll.user32.MessageBoxW(0, text, 'Dark Reign', 0x10)


def edge():
    for root in ('ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'):
        p = os.path.join(os.environ.get(root, ''), 'Microsoft', 'Edge', 'Application', 'msedge.exe')
        if os.path.exists(p):
            return p
    return shutil.which('msedge')


def window_open():
    """Edge holds profile/lockfile while any window of this profile runs."""
    lock = os.path.join(PROFILE, 'lockfile')
    try:
        os.remove(lock)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return False


def main():
    exe = edge()
    if not exe:
        return message('Microsoft Edge was not found.')
    try:
        server = Server(('127.0.0.1', PORT), Handler)
    except OSError:
        server = None
        if not window_open():
            return message('Port %d is in use by another program.' % PORT)
    if server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    args = [exe, '--user-data-dir=' + PROFILE, '--app=' + URL, '--no-first-run', '--no-default-browser-check',
            '--disable-background-mode', '--disable-sync', '--start-maximized'] + sys.argv[1:]
    subprocess.Popen(args).wait()
    if server:
        time.sleep(3)   # Edge may hand over to another of its processes
        while window_open():
            time.sleep(2)
        server.shutdown()


main()
