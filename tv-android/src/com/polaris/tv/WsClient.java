package com.polaris.tv;

import android.util.Base64;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class WsClient {
    public interface Listener {
        void onOpen();
        void onTextMessage(String text);
        void onBinaryMessage(byte[] data);
        /** code: the server's close code (1006 when the socket just ended). */
        void onClosed(int code, String reason);
        void onError(Exception err);
    }

    private final URI uri;
    private final Listener listener;
    private final Object writeLock = new Object();
    private final ExecutorService txExecutor = Executors.newSingleThreadExecutor();
    private volatile boolean closed = false;
    private Socket socket;
    private OutputStream out;

    public WsClient(String url, Listener listener) {
        this.uri = URI.create(url);
        this.listener = listener;
    }

    public void connectAsync() {
        Thread t = new Thread(this::runLoop, "polaris-ws-rx");
        t.setDaemon(true);
        t.start();
    }

    private void runLoop() {
        try {
            String host = uri.getHost();
            int port = uri.getPort();
            if (port <= 0) port = "wss".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
            String rawPath = uri.getRawPath();
            if (rawPath == null || rawPath.isEmpty()) rawPath = "/";
            if (uri.getRawQuery() != null && !uri.getRawQuery().isEmpty()) {
                rawPath += "?" + uri.getRawQuery();
            }

            socket = new Socket();
            socket.setTcpNoDelay(true);
            socket.setReceiveBufferSize(512 * 1024);
            socket.connect(new InetSocketAddress(host, port), 5000);

            BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 65536);
            out = socket.getOutputStream();

            byte[] keyBytes = new byte[16];
            new SecureRandom().nextBytes(keyBytes);
            String secKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP);

            String req = "GET " + rawPath + " HTTP/1.1\r\n" +
                    "Host: " + host + ":" + port + "\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: " + secKey + "\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n";
            out.write(req.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            String statusLine = readHeaderLine(in);
            if (statusLine == null) throw new EOFException();
            if (!statusLine.matches("HTTP/1\\.[01] 101(?: .*|$)")) {
                if (statusLine.matches("HTTP/1\\.[01] (?:4(?!08|29)[0-9]{2}|[23][0-9]{2})(?: .*|$)")) {
                    throw new java.net.ProtocolException("WebSocket upgrade refused");
                }
                throw new IOException("WebSocket handshake rejected: " + statusLine);
            }
            while (true) {
                String line = readHeaderLine(in);
                if (line == null || line.isEmpty()) break;
            }

            listener.onOpen();

            int fragOpcode = -1;
            ByteArrayOutputStream fragBuf = new ByteArrayOutputStream();

            while (!closed) {
                int b1 = in.read();
                if (b1 < 0) break;
                int b2 = in.read();
                if (b2 < 0) break;

                boolean fin = (b1 & 0x80) != 0;
                int opcode = b1 & 0x0F;
                boolean masked = (b2 & 0x80) != 0;
                long len = b2 & 0x7F;
                if (len == 126) {
                    len = ((in.read() & 0xFF) << 8) | (in.read() & 0xFF);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) {
                        int v = in.read();
                        if (v < 0) throw new EOFException();
                        len = (len << 8) | (v & 0xFFL);
                    }
                }
                if (len < 0 || len > 16 * 1024 * 1024) {
                    throw new java.net.ProtocolException("Invalid WebSocket frame length: " + len);
                }
                byte[] maskKey = null;
                if (masked) {
                    maskKey = readExact(in, 4);
                }
                byte[] payload = readExact(in, (int) len);
                if (masked && maskKey != null) {
                    for (int i = 0; i < payload.length; i++) {
                        payload[i] = (byte) (payload[i] ^ maskKey[i % 4]);
                    }
                }

                if (opcode == 0x8) {
                    int code = payload.length >= 2 ? (((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF)) : 1005;
                    String why = payload.length > 2 ? new String(payload, 2, payload.length - 2, StandardCharsets.UTF_8) : "server_close";
                    closed = true;
                    listener.onClosed(code, why);
                    break;
                } else if (opcode == 0x9) {
                    sendFrame(0xA, payload);
                } else if (opcode == 0xA) {
                    // ignore pong
                } else {
                    int actualOpcode = opcode;
                    if (opcode != 0x0) {
                        fragOpcode = opcode;
                    } else {
                        actualOpcode = fragOpcode;
                    }
                    if (!fin) {
                        fragBuf.write(payload);
                        continue;
                    }
                    byte[] complete;
                    if (fragBuf.size() > 0) {
                        fragBuf.write(payload);
                        complete = fragBuf.toByteArray();
                        fragBuf.reset();
                    } else {
                        complete = payload;
                    }
                    if (actualOpcode == 0x1) {
                        listener.onTextMessage(new String(complete, StandardCharsets.UTF_8));
                    } else if (actualOpcode == 0x2) {
                        listener.onBinaryMessage(complete);
                    }
                }
            }
            if (!closed) {
                listener.onClosed(1006, "eof");
            }
        } catch (Exception e) {
            if (!closed) {
                listener.onError(e);
            }
        } finally {
            close();
        }
    }

    public void sendText(String text) {
        if (closed) return;
        txExecutor.execute(() -> sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8)));
    }

    public void sendBinary(byte[] data) {
        if (closed) return;
        txExecutor.execute(() -> sendFrame(0x2, data));
    }

    private void sendFrame(int opcode, byte[] payload) {
        if (closed || out == null) return;
        try {
            synchronized (writeLock) {
                if (closed || out == null) return;
                ByteArrayOutputStream frame = new ByteArrayOutputStream(14 + payload.length);
                frame.write(0x80 | (opcode & 0x0F));
                int len = payload.length;
                if (len <= 125) {
                    frame.write(0x80 | len);
                } else if (len <= 65535) {
                    frame.write(0x80 | 126);
                    frame.write((len >> 8) & 0xFF);
                    frame.write(len & 0xFF);
                } else {
                    frame.write(0x80 | 127);
                    for (int i = 7; i >= 0; i--) {
                        frame.write((int) (((long) len >> (i * 8)) & 0xFFL));
                    }
                }
                byte[] mask = new byte[4];
                new SecureRandom().nextBytes(mask);
                frame.write(mask);
                byte[] maskedPayload = new byte[len];
                for (int i = 0; i < len; i++) {
                    maskedPayload[i] = (byte) (payload[i] ^ mask[i % 4]);
                }
                frame.write(maskedPayload);
                out.write(frame.toByteArray());
                out.flush();
            }
        } catch (IOException ignored) {
            // socket close path will handle reconnect
        }
    }

    public void close() {
        closed = true;
        txExecutor.shutdownNow();
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
        }
    }

    private static String readHeaderLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
        int prev = -1;
        while (true) {
            int c = in.read();
            if (c < 0) return null;
            if (c == '\n') {
                byte[] bytes = baos.toByteArray();
                int end = bytes.length;
                if (end > 0 && prev == '\r') end--;
                return new String(bytes, 0, end, StandardCharsets.US_ASCII);
            }
            baos.write(c);
            prev = c;
        }
    }

    private static byte[] readExact(InputStream in, int len) throws IOException {
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) throw new EOFException("Unexpected EOF reading " + len + " bytes");
            off += n;
        }
        return buf;
    }
}
