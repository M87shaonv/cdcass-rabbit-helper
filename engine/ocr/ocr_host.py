# -*- coding: utf-8 -*-
"""OCR 服务守护启动器。

用法：pythonw ocr_host.py <ddddocr_server.py> <端口>

把 ddddocr_server.py 当 __main__ 跑起来，并在父进程消失时立即退出：
- stdin 管道关闭（父进程正常退出或被杀掉，Node 给的 stdin 管道随之关闭）
- 父进程 PID 不再存活（兜底，应对 stdin 不是管道的情况）
任一条件成立都 os._exit，保证不会留下占着端口的孤儿服务。
"""
import ctypes
import os
import runpy
import sys
import threading
import time

_kernel32 = None
if os.name == "nt":
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.OpenProcess.restype = ctypes.c_void_p
    _kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    _kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    _kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    _kernel32.PeekNamedPipe.restype = ctypes.c_int
    _kernel32.PeekNamedPipe.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong,
                                        ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
                                        ctypes.POINTER(ctypes.c_ulong)]
    _kernel32.ReadFile.restype = ctypes.c_int
    _kernel32.ReadFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong,
                                   ctypes.POINTER(ctypes.c_ulong), ctypes.c_void_p]

SYNCHRONIZE = 0x00100000
POLL_SECONDS = 2
ERROR_INVALID_FUNCTION = 1
ERROR_INVALID_HANDLE = 6

# 鉴权 token：由桌面主进程随机生成并通过环境变量下发。设置后所有请求必须带 X-OCR-Token，
# 否则本机任意网页/程序都能直接调用识别接口（127.0.0.1 不是访问边界）。
_TOKEN = (os.environ.get("CDCAS_OCR_TOKEN") or "").strip()


def _install_token_guard():
    """在第三方 ddddocr_server.py 前加一道 token 校验。

    服务脚本不便改动，这里在 BaseHTTPRequestHandler.parse_request 层拦截：
    没带正确 token 的请求直接 401，不进入任何 do_GET/do_POST 逻辑。
    """
    if not _TOKEN:
        return
    import http.server as _hs
    orig = _hs.BaseHTTPRequestHandler.parse_request
    if getattr(orig, "_xt_guard", False):
        return

    def parse_request(self):
        if not orig(self):
            return False
        try:
            got = self.headers.get("X-OCR-Token") if self.headers is not None else None
        except Exception:
            got = None
        if got == _TOKEN:
            self._xt_ok = True
            return True
        try:
            body = b'{"ok":false,"error":"unauthorized"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True
        except Exception:
            pass
        return False

    parse_request._xt_guard = True
    _hs.BaseHTTPRequestHandler.parse_request = parse_request

    # 给通过鉴权的响应打一个标记头：客户端据此确认“这是我拉起并带鉴权的服务”，
    # 而不是碰巧占了 8899 的旧实例（旧实例同样会回 {"ok":true}）。
    orig_send = _hs.BaseHTTPRequestHandler.send_response

    def send_response(self, code, message=None):
        orig_send(self, code, message)
        try:
            if getattr(self, "_xt_ok", False):
                self.send_header("X-OCR-Auth", "1")
        except Exception:
            pass

    send_response._xt_guard = True
    _hs.BaseHTTPRequestHandler.send_response = send_response


def _parent_alive(ppid):
    h = _kernel32.OpenProcess(SYNCHRONIZE, False, ppid)
    if not h:
        return False
    try:
        # WAIT_OBJECT_0(0) 表示进程已结束
        return _kernel32.WaitForSingleObject(h, 0) != 0
    finally:
        _kernel32.CloseHandle(h)


def _watch_parent(ppid):
    while True:
        time.sleep(POLL_SECONDS)
        if not _parent_alive(ppid):
            os._exit(0)


def _stdin_open(handle):
    """stdin 管道还连着（父进程还在）返回 True；已关闭返回 False。"""
    try:
        import msvcrt
        avail = ctypes.c_ulong(0)
        if _kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(avail), None):
            if avail.value:
                _kernel32.ReadFile(handle, ctypes.create_string_buffer(4096), 4096, None, None)
            return True
        err = ctypes.get_last_error()
        return err not in (ERROR_INVALID_FUNCTION, ERROR_INVALID_HANDLE, 109, 232)
    except Exception:
        return True


def _watch_stdin():
    # 只能轮询、不能阻塞读：一个线程阻塞在 read 时，numpy / onnxruntime 的原生模块加载会卡死（实测）
    if not sys.stdin:
        return
    try:
        import msvcrt
        handle = msvcrt.get_osfhandle(0)
    except Exception:
        return
    if not _stdin_open(handle):
        return  # stdin 不是管道（控制台 / 文件），只靠父进程监视
    while _stdin_open(handle):
        time.sleep(0.5)
    os._exit(0)


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("usage: ocr_host.py <ddddocr_server.py> <port>\n")
        sys.exit(2)
    server, port = sys.argv[1], sys.argv[2]

    _install_token_guard()

    threading.Thread(target=_watch_parent, args=(os.getppid(),), daemon=True).start()
    threading.Thread(target=_watch_stdin, daemon=True).start()

    # 服务脚本启动时的 os.system("title ...") 在 pythonw（无控制台）下会闪一个黑色命令行窗口，拦掉
    os.system = lambda *a, **k: 0

    sys.argv = [server, port]
    runpy.run_path(server, run_name="__main__")


if __name__ == "__main__":
    main()
