package com.novelreader.app;

import android.content.Context;
import android.content.res.AssetManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * 手机端内嵌 HTTP 服务。
 *
 * 同一个服务承担两件事：
 * 1. WebView 的界面（http://127.0.0.1:port/）—— 手机自己看小说、改文章，不需要电脑；
 * 2. 局域网给电脑用（http://手机IP:port/api/...）—— 电脑推书、取回修改。
 *
 * 局域网访问需要 PIN（显示在「传输」页）；127.0.0.1 免 PIN。
 */
public class LocalServer {
    public static final int BASE_PORT = 8765;
    private static final int BIND_ATTEMPTS = 20;
    /** 每个连接线程记住本次请求是否接受 gzip */
    private static final ThreadLocal<Boolean> ACCEPT_GZIP = new ThreadLocal<Boolean>();
    private static final long MAX_BODY = 64L * 1024 * 1024;

    private final Context appContext;
    private final BookStore store;

    private ServerSocket server;
    private ExecutorService pool;
    private volatile boolean running;
    private volatile int port = BASE_PORT;

    public LocalServer(Context ctx, BookStore store) {
        this.appContext = ctx.getApplicationContext();
        this.store = store;
    }

    public int port() {
        return port;
    }

    public synchronized int start() throws IOException {
        if (running) return port;
        IOException last = null;
        for (int i = 0; i < BIND_ATTEMPTS; i++) {
            int candidate = BASE_PORT + i;
            try {
                ServerSocket s = new ServerSocket();
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress("0.0.0.0", candidate), 50);
                server = s;
                port = candidate;
                break;
            } catch (IOException e) {
                last = e;
            }
        }
        if (server == null) {
            throw last == null ? new IOException("没有可用端口") : last;
        }
        running = true;
        pool = Executors.newFixedThreadPool(8);
        Thread t = new Thread(new Runnable() {
            public void run() {
                acceptLoop();
            }
        }, "novel-reader-http");
        t.setDaemon(true);
        t.start();
        return port;
    }

    public synchronized void stop() {
        running = false;
        if (server != null) {
            try {
                server.close();
            } catch (IOException ignored) {
                // 关闭即可
            }
            server = null;
        }
        if (pool != null) {
            pool.shutdownNow();
            pool = null;
        }
    }

    private void acceptLoop() {
        while (running) {
            try {
                final Socket socket = server.accept();
                pool.execute(new Runnable() {
                    public void run() {
                        handle(socket);
                    }
                });
            } catch (IOException e) {
                if (!running) return;
            } catch (RuntimeException e) {
                if (!running) return;
            }
        }
    }

    // ---------------------------------------------------------------- 请求处理

    private void handle(Socket socket) {
        try {
            socket.setSoTimeout(30000);
            socket.setTcpNoDelay(true);
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 16384);

            String requestLine = readLine(in);
            if (requestLine == null) return;
            Map<String, String> headers = new HashMap<String, String>();
            String line;
            int guard = 0;
            while ((line = readLine(in)) != null && line.length() > 0 && guard++ < 200) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(), line.substring(colon + 1).trim());
                }
            }

            String acceptEncoding = headers.get("accept-encoding");
            ACCEPT_GZIP.set(acceptEncoding != null && acceptEncoding.toLowerCase().contains("gzip"));

            long length = 0;
            String cl = headers.get("content-length");
            if (cl != null) {
                try {
                    length = Long.parseLong(cl.trim());
                } catch (NumberFormatException ignored) {
                    length = 0;
                }
            }
            if (length > MAX_BODY) {
                sendJson(socket, 413, error("TOO_LARGE", "请求体太大", 413));
                return;
            }
            byte[] body = new byte[(int) length];
            readFully(in, body);
            // 大书传过来时电脑端会 gzip 请求体（430 章约 1MB → 300KB）
            String encoding = headers.get("content-encoding");
            if (body.length > 0 && encoding != null && encoding.toLowerCase().contains("gzip")) {
                body = gunzip(body);
            }

            String[] parts = requestLine.split(" ");
            String method = parts.length > 0 ? parts[0] : "";
            String target = parts.length > 1 ? parts[1] : "/";

            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }
            if (path.length() == 0) path = "/";

            boolean loopback = isLoopback(socket.getInetAddress());
            if (!loopback) {
                if (!store.lanEnabled()) {
                    sendJson(socket, 403, error("LAN_OFF", "手机上的局域网开关是关的：在「传输」页打开后再连", 403));
                    return;
                }
                String pin = headers.get("x-phone-pin");
                if (pin == null || !pin.trim().equals(store.pin())) {
                    sendJson(socket, 401, error("PIN", "PIN 不正确，请对照手机「传输」页重新输入", 401));
                    return;
                }
            }

            route(socket, method, path, query, loopback, body);
        } catch (JSONException e) {
            safeJson(socket, 400, parseError());
        } catch (IOException e) {
            // 连接被客户端断开：忽略
        } catch (RuntimeException e) {
            try {
                safeJson(socket, 500, error("SERVER", "手机处理请求出错：" + e.getMessage(), 500));
            } catch (JSONException ignored) {
                // 错误 JSON 都拼不出来时只能放弃这次响应
            }
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
                // 已关闭
            }
        }
    }

    private void route(Socket socket, String method, String rawPath, String query, boolean loopback, byte[] body)
            throws IOException, JSONException {
        String path = rawPath;

        // 静态资源与页面
        if (path.equals("/app.js")) {
            sendAsset(socket, "web/app.js", "application/javascript; charset=utf-8");
            return;
        }
        if (path.equals("/style.css")) {
            sendAsset(socket, "web/style.css", "text/css; charset=utf-8");
            return;
        }
        if (path.equals("/") || path.equals("/index.html") || path.equals("/transfer") || path.equals("/books")) {
            sendAsset(socket, "web/index.html", "text/html; charset=utf-8");
            return;
        }

        if (!path.startsWith("/api/")) {
            sendJson(socket, 404, error("NOT_FOUND", "没有这个页面", 404));
            return;
        }

        if (path.equals("/api/status")) {
            if (!"GET".equals(method)) {
                sendJson(socket, 405, error("METHOD", "只支持 GET", 405));
                return;
            }
            JSONObject data = new JSONObject();
            data.put("ip", lanIp());
            data.put("port", port);
            data.put("version", BuildInfo.VERSION);
            data.put("lanEnabled", store.lanEnabled());
            data.put("books", store.listBooks());
            if (loopback) data.put("pin", store.pin());
            sendJson(socket, 200, ok(data));
            return;
        }

        if (path.equals("/api/books")) {
            sendJson(socket, 200, ok(store.listBooks()));
            return;
        }

        if (path.startsWith("/api/books/")) {
            String rest = path.substring("/api/books/".length());
            int slash = rest.indexOf('/');
            String bookId = decode(slash < 0 ? rest : rest.substring(0, slash));
            if (slash < 0) {
                if (!"GET".equals(method)) {
                    sendJson(socket, 405, error("METHOD", "只支持 GET", 405));
                    return;
                }
                sendJson(socket, 200, ok(store.readBook(bookId)));
                return;
            }
            String tail = rest.substring(slash + 1);
            if (tail.equals("lastRead")) {
                if (!"PUT".equals(method)) {
                    sendJson(socket, 405, error("METHOD", "只支持 PUT", 405));
                    return;
                }
                JSONObject payload = parseBody(body);
                JSONObject saved = store.setLastRead(bookId, payload.getInt("chapterIdx"), payload.optDouble("ratio", 0));
                sendJson(socket, 200, ok(saved));
                return;
            }
            if (tail.startsWith("chapters/")) {
                if (!"PUT".equals(method)) {
                    sendJson(socket, 405, error("METHOD", "只支持 PUT", 405));
                    return;
                }
                int idx = Integer.parseInt(tail.substring("chapters/".length()).trim());
                JSONObject payload = parseBody(body);
                String content = payload.optString("content", "");
                sendJson(socket, 200, ok(store.editChapter(bookId, idx, content)));
                return;
            }
            sendJson(socket, 404, error("NOT_FOUND", "没有这个接口", 404));
            return;
        }

        if (path.equals("/api/import")) {
            if (!"POST".equals(method)) {
                sendJson(socket, 405, error("METHOD", "只支持 POST", 405));
                return;
            }
            boolean force = query.contains("force=1");
            JSONObject incoming = parseBody(body);
            sendJson(socket, 200, ok(store.importBook(incoming, force)));
            return;
        }

        if (path.startsWith("/api/export/")) {
            if (!"GET".equals(method)) {
                sendJson(socket, 405, error("METHOD", "只支持 GET", 405));
                return;
            }
            String bookId = decode(path.substring("/api/export/".length()));
            sendJson(socket, 200, ok(store.readBook(bookId)));
            return;
        }

        if (path.equals("/api/settings")) {
            if (!"PUT".equals(method)) {
                sendJson(socket, 405, error("METHOD", "只支持 PUT", 405));
                return;
            }
            JSONObject payload = parseBody(body);
            store.setLanEnabled(payload.optBoolean("lanEnabled", true));
            JSONObject data = new JSONObject();
            data.put("lanEnabled", store.lanEnabled());
            sendJson(socket, 200, ok(data));
            return;
        }

        sendJson(socket, 404, error("NOT_FOUND", "没有这个接口", 404));
    }

    // ---------------------------------------------------------------- 响应与解析

    private static JSONObject ok(Object data) throws JSONException {
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("data", data instanceof JSONObject || data instanceof JSONArray ? data : JSONObject.wrap(data));
        return out;
    }

    private static JSONObject error(String code, String message, int status) throws JSONException {
        JSONObject err = new JSONObject();
        err.put("code", code);
        err.put("message", message);
        JSONObject out = new JSONObject();
        out.put("ok", false);
        out.put("error", err);
        return out;
    }

    private static JSONObject parseBody(byte[] body) throws JSONException {
        String text = new String(body, StandardCharsets.UTF_8).trim();
        return text.length() == 0 ? new JSONObject() : new JSONObject(text);
    }

    private void sendJson(Socket socket, int status, JSONObject payload) throws IOException {
        byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
        // 整本书的导出动辄上 MB，超过 64KB 就压一下；只在对方声明接受 gzip 时才压
        if (bytes.length > 64 * 1024 && Boolean.TRUE.equals(ACCEPT_GZIP.get())) {
            writeResponse(socket, status, "application/json; charset=utf-8", gzip(bytes), true);
        } else {
            writeResponse(socket, status, "application/json; charset=utf-8", bytes);
        }
    }

    private static byte[] gzip(byte[] data) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.max(256, data.length / 3));
        GZIPOutputStream gz = new GZIPOutputStream(bos);
        gz.write(data);
        gz.close();
        return bos.toByteArray();
    }

    private static byte[] gunzip(byte[] data) throws IOException {
        GZIPInputStream gis = new GZIPInputStream(new java.io.ByteArrayInputStream(data));
        ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.max(256, data.length * 3));
        byte[] buf = new byte[8192];
        int n;
        try {
            while ((n = gis.read(buf)) > 0) bos.write(buf, 0, n);
        } finally {
            gis.close();
        }
        return bos.toByteArray();
    }

    private static JSONObject parseError() {
        try {
            return error("PARSE", "请求内容不是合法 JSON", 400);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    private void safeJson(Socket socket, int status, JSONObject payload) {
        try {
            sendJson(socket, status, payload);
        } catch (Exception ignored) {
            // 连接可能已断开
        }
    }

    private void sendAsset(Socket socket, String name, String contentType) throws IOException {
        AssetManager assets = appContext.getAssets();
        InputStream is = null;
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try {
            is = assets.open(name);
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        } finally {
            if (is != null) is.close();
        }
        writeResponse(socket, 200, contentType, bos.toByteArray());
    }

    private void writeResponse(Socket socket, int status, String contentType, byte[] body) throws IOException {
        writeResponse(socket, status, contentType, body, false);
    }

    private void writeResponse(Socket socket, int status, String contentType, byte[] body, boolean gzipped)
            throws IOException {
        OutputStream out = socket.getOutputStream();
        String head = "HTTP/1.1 " + status + " " + statusText(status) + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + (gzipped ? "Content-Encoding: gzip\r\n" : "")
                + "Cache-Control: no-store\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static String statusText(int status) {
        if (status == 200) return "OK";
        if (status == 401) return "Unauthorized";
        if (status == 403) return "Forbidden";
        if (status == 404) return "Not Found";
        if (status == 405) return "Method Not Allowed";
        if (status == 413) return "Payload Too Large";
        return "Internal Server Error";
    }

    // ---------------------------------------------------------------- 工具

    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') {
                int len = sb.length();
                if (len > 0 && sb.charAt(len - 1) == '\r') sb.setLength(len - 1);
                return sb.toString();
            }
            sb.append((char) c);
        }
        return sb.length() == 0 ? null : sb.toString();
    }

    private static void readFully(InputStream in, byte[] target) throws IOException {
        int off = 0;
        while (off < target.length) {
            int n = in.read(target, off, target.length - off);
            if (n < 0) break;
            off += n;
        }
    }

    private static boolean isLoopback(InetAddress address) {
        if (address == null) return false;
        return address.isLoopbackAddress() || address.isAnyLocalAddress();
    }

    private static String decode(String raw) {
        try {
            return java.net.URLDecoder.decode(raw, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            return raw;
        } catch (IllegalArgumentException e) {
            return raw;
        }
    }

    /** 手机在局域网里的 IPv4，拿不到时给 127.0.0.1。 */
    public static String lanIp() {
        try {
            List<NetworkInterface> list = Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface ni : list) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                List<InetAddress> addrs = Collections.list(ni.getInetAddresses());
                for (InetAddress a : addrs) {
                    if (a instanceof Inet4Address && !a.isLoopbackAddress()) {
                        String host = a.getHostAddress();
                        if (host != null && host.indexOf(':') < 0) return host;
                    }
                }
            }
        } catch (Exception ignored) {
            // 退回本机地址
        }
        return "127.0.0.1";
    }
}
