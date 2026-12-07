package com.polaris.tv;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.Gravity;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

public class MainActivity extends Activity implements SurfaceHolder.Callback {
    private static final String TAG = "PolarisTV";
    private static final String PREFS_NAME = "polaris_tv_prefs";
    private static final String KEY_LAST_SERVER = "last_server";
    private static final String KEY_HOST_PINS = "host_pins_v1";

    /** P7: how long to wait for a challenge from a host whose capability is unknown before using the legacy path. */
    private static final long V2_PROBE_TIMEOUT_MS = 5000L;
    private static final int PROMPT_NONE = 0;
    private static final int PROMPT_NEW_HOST = 1;
    private static final int PROMPT_RETRY = 2;

    private static final int MODE_NONE = 0;
    private static final int MODE_JPEG = 1;
    private static final int MODE_CODEC = 2;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService decodeExecutor = Executors.newSingleThreadExecutor();
    private final AtomicReference<byte[]> pendingJpeg = new AtomicReference<>(null);
    private volatile boolean jpegDecodeScheduled = false;

    private final Object surfaceLock = new Object();
    private final Paint blitPaint = new Paint(Paint.FILTER_BITMAP_FLAG);

    private FrameLayout surfaceContainer;
    private SurfaceView activeSurfaceView;
    private volatile int surfaceMode = MODE_NONE;
    private volatile boolean surfaceReady = false;
    private volatile int fixedSurfaceW = 0;
    private volatile int fixedSurfaceH = 0;
    private volatile boolean surfaceSwitchPending = false;

    private TvTheme.StatusPanel waitingOverlay;
    private TextView hudBar;

    private volatile boolean destroyed = false;
    private volatile boolean hasRenderedFrame = false;
    private volatile boolean hudPinned = false;
    private volatile int scalePresetIndex = 0; // 0=4K HiDPI(balanced), 1=2K HiDPI(compact), 2=Large Couch(large)

    private int physWidth = 3840;
    private int physHeight = 2160;
    private volatile int renderWidth = 0;
    private volatile int renderHeight = 0;

    private volatile String activeServerWs = "";
    private volatile String activeToken = "";
    private volatile String activeCodecLabel = "待命";
    private volatile WsClient wsClient;

    // ---- P7 receiver trust ----
    private HostPins hostPins;
    private ReceiverIdentity identity;
    private String identityError = "";
    private final Object sendLock = new Object();
    /** Bumped on every new socket so late callbacks and timers from an older one are ignored. */
    private volatile int connGen = 0;
    private volatile ReceiverHandshake pendingHs;
    private volatile RecordLayer records;
    private volatile boolean v2Socket = false;
    private volatile boolean legacySession = false;
    private volatile boolean v2ProbeOnly = false;
    private volatile String sessionHostPub = "";
    private volatile String sessionHostName = "";
    private volatile String sessionAddr = "";
    private volatile boolean autoReconnect = true;
    private volatile boolean closeHandled = false;
    private volatile int promptAction = PROMPT_NONE;
    private volatile String promptHostFp = "";
    private volatile String promptHostAddr = "";
    private volatile String confirmedNewHostFp = "";
    private volatile long forgetArmedAtMs = 0L;
    private volatile boolean pairingShown = false;
    private final InvitePolicy invitePolicy = new InvitePolicy();
    private volatile DatagramSocket tvResponder;

    // Two separate things this TV does (networking.md D4b), never mixed: second screen, or remote (control a computer).
    private static final int UI_HOME = 0;
    private static final int UI_SECOND = 1;
    private static final int UI_REMOTE = 2;
    private volatile int uiMode = UI_HOME;
    private HomeScreen home;
    private ControlInput control;
    /** The current socket is the TV remote channel (/tv-remote-ws), not second screen. */
    private volatile boolean remoteChannel = false;
    private final List<Beacon> remoteChoices = new ArrayList<>();
    private long lastBackAtMs = 0L;
    private long hudMessageUntilMs = 0L;
    private RemoteToolbar toolbar;
    private int remoteW = 0;
    private int remoteH = 0;
    private final Runnable pingTask = new Runnable() {
        @Override
        public void run() {
            if (destroyed || uiMode != UI_REMOTE || control == null || !control.isActive()) return;
            sendRemote("tv_remote:ping", "t", android.os.SystemClock.elapsedRealtime());
            mainHandler.postDelayed(this, 2000L);
        }
    };

    private MediaCodec mediaCodec;
    private String configuredMime = "";
    private byte[] lastCsd0 = null;
    private byte[] lastCsd1 = null;
    private boolean seenKeyframe = false;
    private long videoPtsUs = 0L;
    private long lastKeyframeReqMs = 0L;

    private long fpsWindowStartMs = 0L;
    private int fpsCounter = 0;
    private int currentFps = 0;

    private final Runnable hideHudTask = () -> {
        if (!hudPinned && hasRenderedFrame && hudBar != null) {
            hudBar.setVisibility(View.GONE);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        applyImmersiveFullscreen();
        detectPhysicalDisplaySize();
        hostPins = HostPins.parse(getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_HOST_PINS, ""));
        buildUi();
        attachSurfaceForMode(MODE_JPEG);
        handleServerIntent(getIntent());
        if (activeServerWs != null && !activeServerWs.isEmpty()) enterSecondScreen();
        else showHome("");
        startTvResponder();
    }

    // ---- P7: computers can search for this TV and invite it (UDP 9448) ----

    private void startTvResponder() {
        Thread t = new Thread(() -> {
            DatagramSocket sock = null;
            try {
                sock = new DatagramSocket(null);
                sock.setReuseAddress(true);
                sock.bind(new java.net.InetSocketAddress(InvitePolicy.PORT));
                tvResponder = sock;
                ensureIdentity();
                byte[] buf = new byte[4096];
                while (!destroyed) {
                    DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                    sock.receive(pkt);
                    try {
                        handleTvDiscoveryPacket(sock, pkt);
                    } catch (Exception e) {
                        Log.d(TAG, "tv discovery packet ignored: " + e.getMessage());
                    }
                }
            } catch (Exception e) {
                if (!destroyed) Log.w(TAG, "tv responder stopped: " + e.getMessage());
            } finally {
                if (sock != null) sock.close();
            }
        }, "polaris-tv-responder");
        t.setDaemon(true);
        t.start();
    }

    private String connectedHostFp() {
        String pub = sessionHostPub;
        return (records != null && ReceiverHandshake.isP256Hex(pub)) ? ReceiverHandshake.fingerprint(pub) : "";
    }

    private String tvState() {
        if (promptAction != PROMPT_NONE) return "prompt";
        if (hasRenderedFrame) return "streaming";
        if (pairingShown) return "pairing";
        if (records != null || (legacySession && !activeToken.isEmpty())) return "waiting";
        if (wsClient != null) return "connecting";
        return "idle";
    }

    private void handleTvDiscoveryPacket(DatagramSocket sock, DatagramPacket pkt) throws Exception {
        JSONObject msg = new JSONObject(new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8));
        String type = msg.optString("type");
        String senderIp = pkt.getAddress().getHostAddress();
        JSONObject reply = new JSONObject();
        reply.put("v", 1);
        reply.put("ts", msg.optLong("ts", System.currentTimeMillis()));
        if ("polaris:tv-discover".equals(type)) {
            reply.put("type", "polaris:tv-beacon");
            reply.put("name", Build.MODEL + " (Polaris TV)");
            ReceiverIdentity id = identity;
            reply.put("receiverFp", id != null ? ReceiverHandshake.fingerprint(id.publicKeyHex()) : "");
            reply.put("state", tvState());
            reply.put("paired", hostPins.byFingerprint(msg.optString("hostFp", "")) != null);
            reply.put("connectedHostFp", connectedHostFp());
        } else if ("polaris:tv-invite".equals(type)) {
            reply.put("type", "polaris:tv-invite-result");
            String wsBase = msg.optString("wsBase", "");
            String hostFp = msg.optString("hostFp", "");
            String hostName = msg.optString("hostName", "").replaceAll("[\\p{Cntrl}]", "");
            if (hostName.length() > 64) hostName = hostName.substring(0, 64);
            String bad = InvitePolicy.checkTarget(wsBase, senderIp);
            String decision;
            if (!bad.isEmpty()) {
                decision = bad;
            } else if (!invitePolicy.allow(System.currentTimeMillis())) {
                decision = "rate-limited";
            } else if (uiMode == UI_REMOTE) {
                decision = "busy"; // controlling a computer: second screen waits until the user goes back home
            } else {
                String streamingFp = hasRenderedFrame ? connectedHostFp() : "";
                decision = InvitePolicy.decide(hostFp, streamingFp, hostPins.byFingerprint(hostFp) != null, !hostPins.isEmpty());
            }
            reply.put("ok", "connect".equals(decision) || "confirm-on-tv".equals(decision) || "already-connected".equals(decision));
            reply.put("reason", decision);
            final String fName = hostName;
            if ("connect".equals(decision)) {
                mainHandler.post(() -> acceptInvite(wsBase));
            } else if ("confirm-on-tv".equals(decision)) {
                mainHandler.post(() -> {
                    if (uiMode == UI_REMOTE) return;
                    uiMode = UI_SECOND;
                    if (home != null) home.hide();
                    promptAction = PROMPT_NEW_HOST;
                    promptHostFp = hostFp;
                    promptHostAddr = wsBase;
                    autoReconnect = false;
                    setWaitingStatus("电脑「" + (fName.isEmpty() ? senderIp : fName) + "」邀请本机作为副屏",
                            "指纹 " + hostFp + " · 按 OK 接受并核对配对码，按 → 忽略");
                });
            }
        } else {
            return;
        }
        byte[] out = reply.toString().getBytes(StandardCharsets.UTF_8);
        sock.send(new DatagramPacket(out, out.length, pkt.getAddress(), pkt.getPort()));
    }

    /** An invite from a pinned computer (or the first one): connect to it with the normal handshake. */
    private void acceptInvite(String wsBase) {
        if (destroyed || uiMode == UI_REMOTE) return;
        uiMode = UI_SECOND;
        if (home != null) home.hide();
        promptAction = PROMPT_NONE;
        autoReconnect = true;
        activeServerWs = wsBase;
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_LAST_SERVER, wsBase).apply();
        ioExecutor.execute(() -> connectWebSocket(wsBase, true, false));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleServerIntent(intent);
        if (uiMode == UI_REMOTE || activeServerWs == null || activeServerWs.isEmpty()) return;
        uiMode = UI_SECOND;
        if (home != null) home.hide();
        autoReconnect = true;
        reconnectSoon(50);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersiveFullscreen();
        if (control != null) control.onWindowFocus(hasFocus);
    }

    @Override
    protected void onStop() {
        // HOME or another app while controlling: lift every key on the computer, end the session, back to home.
        if (uiMode == UI_REMOTE) stopRemote("已退出控制模式");
        super.onStop();
    }

    private void applyImmersiveFullscreen() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        );
    }

    private void detectPhysicalDisplaySize() {
        try {
            Display display = getWindowManager().getDefaultDisplay();
            Display.Mode mode = display.getMode();
            if (mode != null && mode.getPhysicalWidth() > 0 && mode.getPhysicalHeight() > 0) {
                physWidth = mode.getPhysicalWidth();
                physHeight = mode.getPhysicalHeight();
            }
        } catch (Throwable t) {
            Log.w(TAG, "detectPhysicalDisplaySize failed", t);
        }
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        surfaceContainer = new FrameLayout(this);
        surfaceContainer.setBackgroundColor(Color.BLACK);
        root.addView(surfaceContainer, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        waitingOverlay = new TvTheme.StatusPanel(this);
        waitingOverlay.setBrand("Polaris TV · " + physWidth + "×" + physHeight + " · " + Build.MODEL);
        waitingOverlay.set("正在扫描局域网内的 Polaris 电脑...", "遥控器 OK 信息 / ↓ 切换桌面大小 / → 重连");

        root.addView(waitingOverlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        toolbar = new RemoteToolbar(this, new RemoteToolbar.Actions() {
            @Override
            public void onConfigure(String quality, int fps, int display, Boolean swapCtrlCmd) {
                try {
                    JSONObject m = new JSONObject();
                    m.put("type", "tv_remote:configure");
                    if (quality != null) m.put("quality", quality);
                    if (fps > 0) m.put("fps", fps);
                    if (display >= 0) m.put("display", display);
                    if (swapCtrlCmd != null) m.put("swapCtrlCmd", swapCtrlCmd.booleanValue());
                    if (remoteChannel) sendControl(m);
                } catch (Exception ignored) {
                }
                if (display >= 0) showHudMessage("正在切换显示器…", 2500);
            }

            @Override
            public void onHotkey(String name) {
                sendRemote("tv_remote:hotkey", "name", name);
            }

            @Override
            public void onLock() {
                sendRemote("tv_remote:lock", null, null);
                showHudMessage("已锁定电脑，用键盘输入密码即可解锁", 4000);
            }

            @Override
            public void onDisconnect() {
                stopRemote("已退出控制");
            }

            @Override
            public void onFillChanged(boolean fill) {
                applyVideoLayout();
            }
        });
        root.addView(toolbar, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        control = new ControlInput(this, mainHandler, this::sendControlJson);
        control.setLocal(new ControlInput.Local() {
            @Override
            public boolean toolbarOpen() {
                return toolbar.isOpen();
            }

            @Override
            public void onToolbarPointer(float x, float y, boolean click) {
                toolbar.onPointerMove(x, y);
                if (click) toolbar.onPointerClick(x, y);
            }

            @Override
            public void onTopEdge() {
                openToolbar();
            }
        });
        root.addView(control.view(), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        hudBar = TvTheme.pill(this);
        int dotPx = TvTheme.px(this, 14);
        hudBar.setCompoundDrawablesWithIntrinsicBounds(TvTheme.dot(TvTheme.GREEN, dotPx), null, null, null);
        hudBar.setCompoundDrawablePadding(TvTheme.px(this, 18));
        FrameLayout.LayoutParams hudLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
        );
        hudLp.gravity = Gravity.TOP | Gravity.END;
        hudLp.setMargins(TvTheme.px(this, 96), TvTheme.px(this, 54), TvTheme.px(this, 96), TvTheme.px(this, 54));
        root.addView(hudBar, hudLp);
        updateHudText();

        home = new HomeScreen(this, new HomeScreen.Listener() {
            @Override
            public void onSecondScreen() {
                enterSecondScreen();
            }

            @Override
            public void onRemote() {
                enterRemote();
            }

            @Override
            public void onPickComputer(int index) {
                Beacon b = null;
                synchronized (remoteChoices) {
                    if (index >= 0 && index < remoteChoices.size()) b = remoteChoices.get(index);
                }
                if (b != null) connectRemote(b);
            }
        });
        root.addView(home, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        setContentView(root);
    }

    private void attachSurfaceForMode(int targetMode) {
        synchronized (surfaceLock) {
            if (surfaceMode == targetMode && activeSurfaceView != null) {
                surfaceSwitchPending = false;
                return;
            }
            surfaceReady = false;
            fixedSurfaceW = 0;
            fixedSurfaceH = 0;
            releaseMediaCodec();
            surfaceContainer.removeAllViews();

            SurfaceView sv = new SurfaceView(this);
            sv.getHolder().addCallback(this);
            surfaceContainer.addView(sv, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
            ));
            activeSurfaceView = sv;
            if (uiMode == UI_REMOTE) applyVideoLayout();
            surfaceMode = targetMode;
            surfaceSwitchPending = false;
        }
    }

    private void requestSurfaceModeSwitch(int targetMode) {
        synchronized (surfaceLock) {
            if (surfaceMode == targetMode || surfaceSwitchPending || destroyed) return;
            surfaceSwitchPending = true;
        }
        mainHandler.post(() -> {
            if (!destroyed) attachSurfaceForMode(targetMode);
        });
    }

    private void handleServerIntent(Intent intent) {
        if (intent == null) return;
        String srv = intent.getStringExtra("server");
        if (srv != null && !srv.trim().isEmpty()) {
            String normalized = normalizeWsBase(srv.trim());
            activeServerWs = normalized;
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_LAST_SERVER, normalized)
                    .apply();
        }
    }

    private String normalizeWsBase(String raw) {
        String s = raw.trim();
        if (s.startsWith("http://")) s = "ws://" + s.substring(7);
        else if (s.startsWith("https://")) s = "wss://" + s.substring(8);
        else if (!s.startsWith("ws://") && !s.startsWith("wss://")) s = "ws://" + s;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    /** A host found by UDP discovery, with what its beacon says about P7. */
    private static final class Beacon {
        final String wsBase;
        final boolean receiverTrust;
        final String receiverKeyFp;
        /** The computer has the TV remote channel (/tv-remote-ws). */
        final boolean tvRemote;

        Beacon(String wsBase, boolean receiverTrust, String receiverKeyFp, boolean tvRemote) {
            this.wsBase = wsBase;
            this.receiverTrust = receiverTrust;
            this.receiverKeyFp = receiverKeyFp == null ? "" : receiverKeyFp;
            this.tvRemote = tvRemote;
        }
    }

    private void startDiscoveryAndConnect() {
        ioExecutor.execute(() -> {
            if (destroyed) return;
            String target = activeServerWs;
            Beacon beacon = null;
            if (target == null || target.isEmpty()) {
                setWaitingStatus("正在局域网搜寻 Polaris 宿主机...", "UDP 9447 自动发现中");
                beacon = pickBeacon(discoverServersViaUdp());
                target = beacon != null ? beacon.wsBase : "";
            }
            if ((target == null || target.isEmpty())) {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                target = sp.getString(KEY_LAST_SERVER, "");
            }
            if (target == null || target.isEmpty()) {
                setWaitingStatus("暂未发现 Polaris 宿主机", "请在 Mac 上开启 Polaris，2 秒后自动重试...");
                reconnectSoon(2000);
                return;
            }
            activeServerWs = target;
            HostPins.Pin pinnedHere = hostPins.byAddr(target);
            if (beacon != null && !beacon.receiverTrust) {
                // An older desktop: plaintext path, unless this address belongs to a host we paired with (no downgrade).
                if (pinnedHere != null) {
                    refuseDowngrade(pinnedHere);
                    return;
                }
                connectWebSocket(target, false, false);
            } else {
                // New desktop (beacon says so), a pinned address, or unknown (manual / last server): try the handshake;
                // an unknown host that never answers it falls back to the legacy path.
                boolean probeOnly = beacon == null && pinnedHere == null;
                connectWebSocket(target, true, probeOnly);
            }
        });
    }

    /** Pinned hosts first (by the beacon's receiverKeyFp), then any P7 host, then whatever answered first. */
    private Beacon pickBeacon(List<Beacon> found) {
        if (found.isEmpty()) return null;
        for (Beacon b : found) {
            if (b.receiverTrust && hostPins.byFingerprint(b.receiverKeyFp) != null) return b;
        }
        for (Beacon b : found) {
            if (b.receiverTrust) return b;
        }
        return found.get(0);
    }

    private List<Beacon> discoverServersViaUdp() {
        List<Beacon> found = new ArrayList<>();
        DatagramSocket sock = null;
        try {
            sock = new DatagramSocket();
            sock.setBroadcast(true);
            sock.setSoTimeout(1500);
            byte[] payload = ("{\"type\":\"easyremote:discover\",\"ts\":" + System.currentTimeMillis() + "}")
                    .getBytes(StandardCharsets.UTF_8);

            try {
                sock.send(new DatagramPacket(payload, payload.length, InetAddress.getByName("255.255.255.255"), 9447));
            } catch (Exception ignored) {
            }
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    InetAddress bcast = ia.getBroadcast();
                    if (bcast != null) {
                        try {
                            sock.send(new DatagramPacket(payload, payload.length, bcast, 9447));
                        } catch (Exception ignored) {
                        }
                    }
                }
            }

            // Collect every answer for a short window, so a pinned host wins over whichever desktop answered first.
            long deadline = System.currentTimeMillis() + 1500L;
            byte[] rxBuf = new byte[4096];
            while (true) {
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) break;
                sock.setSoTimeout((int) Math.max(1L, found.isEmpty() ? left : Math.min(left, 400L)));
                DatagramPacket pkt = new DatagramPacket(rxBuf, rxBuf.length);
                try {
                    sock.receive(pkt);
                } catch (java.net.SocketTimeoutException timeout) {
                    break;
                }
                try {
                    String jsonStr = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8);
                    JSONObject obj = new JSONObject(jsonStr);
                    if (!"easyremote:beacon".equals(obj.optString("type"))) continue;
                    int port = obj.optInt("port", 9446);
                    JSONArray ips = obj.optJSONArray("lanIps");
                    String hostIp = (ips != null && ips.length() > 0)
                            ? ips.optString(0, pkt.getAddress().getHostAddress())
                            : pkt.getAddress().getHostAddress();
                    JSONObject caps = obj.optJSONObject("capabilities");
                    boolean v2 = caps != null && caps.optInt("receiverTrust", 0) >= 2;
                    boolean tvRemote = v2 && caps.optInt("tvRemote", 0) == 1;
                    String wsBase = "ws://" + hostIp + ":" + port;
                    boolean dup = false;
                    for (Beacon b : found) if (b.wsBase.equals(wsBase)) dup = true;
                    if (!dup) found.add(new Beacon(wsBase, v2, obj.optString("receiverKeyFp", ""), tvRemote));
                } catch (Exception ignored) {
                    // not a beacon
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "UDP discovery miss: " + e.getMessage());
        } finally {
            if (sock != null) {
                try { sock.close(); } catch (Exception ignored) {}
            }
        }
        return found;
    }

    private void refuseDowngrade(HostPins.Pin pin) {
        autoReconnect = false;
        promptAction = PROMPT_RETRY;
        setWaitingStatus("已拒绝未加密连接",
                "「" + displayHostName(pin) + "」已与本机配对，但这次没有提供加密副屏。请升级电脑上的 Polaris 后按 OK 重试");
    }

    private static String displayHostName(HostPins.Pin pin) {
        return pin.hostName != null && !pin.hostName.isEmpty() ? pin.hostName : pin.fingerprint;
    }

    /** Lazily loads (or creates) the Keystore key; failures are reported, never replaced by a software key. */
    private synchronized boolean ensureIdentity() {
        if (identity != null) return true;
        try {
            identity = ReceiverIdentity.loadOrCreate();
            identityError = "";
            return true;
        } catch (Throwable t) {
            Log.e(TAG, "receiver identity unavailable", t);
            identityError = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
            return false;
        }
    }

    private void resetConnectionState() {
        pendingHs = null;
        records = null;
        v2Socket = false;
        legacySession = false;
        v2ProbeOnly = false;
        sessionHostPub = "";
        sessionHostName = "";
        closeHandled = false;
        activeToken = "";
        pairingShown = false;
    }

    /**
     * Opens the receiver socket. v2: P7 handshake (hello → challenge → auth, then only sealed records). probeOnly: the
     * host's capability is unknown, so a host that does not answer the hello gets the legacy path instead.
     */
    private void connectWebSocket(String wsBase, boolean v2, boolean probeOnly) {
        if (destroyed) return;
        WsClient old = wsClient;
        if (old != null) old.close();
        resetConnectionState();
        final int gen = ++connGen;
        sessionAddr = wsBase;

        if (v2 && !ensureIdentity()) {
            if (probeOnly) {
                v2 = false;
            } else {
                autoReconnect = false;
                promptAction = PROMPT_RETRY;
                setWaitingStatus("本机密钥库不可用，无法安全配对", identityError + " · 按 OK 重试");
                return;
            }
        }
        final boolean remote = uiMode == UI_REMOTE;
        if (remote && !v2) return; // the remote channel is P7 only
        remoteChannel = remote;
        final boolean useV2 = v2;
        v2Socket = useV2;
        v2ProbeOnly = useV2 && probeOnly && !remote;

        setWaitingStatus("正在连接 " + wsBase + "...", useV2 ? "正在验证电脑身份" : "等待副屏会话响应（旧版协议 · 未加密）");
        String url = wsBase + (remote ? "/tv-remote-ws" : "/second-screen-ws");
        WsClient client = new WsClient(url, new WsClient.Listener() {
            @Override
            public void onOpen() {
                if (gen != connGen) return;
                if (useV2) sendHello(gen);
                else sendJoinOrResize("second_screen:join");
            }

            @Override
            public void onTextMessage(String text) {
                if (gen != connGen) return;
                handleTextMessage(text, false);
            }

            @Override
            public void onBinaryMessage(byte[] data) {
                if (gen != connGen) return;
                handleSocketBinary(data);
            }

            @Override
            public void onClosed(int code, String reason) {
                if (gen != connGen) return;
                handleSocketClosed(code, reason);
            }

            @Override
            public void onError(Exception err) {
                if (gen != connGen) return;
                onDisconnected("连接失败: " + (err.getMessage() != null ? err.getMessage() : "network"));
            }
        });
        wsClient = client;
        client.connectAsync();
    }

    private JSONObject buildScreenJson() throws Exception {
        String scaleMode = scalePresetIndex == 0 ? "balanced" : scalePresetIndex == 1 ? "compact" : "large";
        int cssW = scalePresetIndex == 2 ? 1280 : (scalePresetIndex == 1 ? 2560 : 1920);
        int cssH = scalePresetIndex == 2 ? 720 : (scalePresetIndex == 1 ? 1440 : 1080);

        JSONObject screen = new JSONObject();
        screen.put("cssWidth", cssW);
        screen.put("cssHeight", cssH);
        screen.put("physWidth", physWidth);
        screen.put("physHeight", physHeight);
        screen.put("screenWidth", cssW);
        screen.put("screenHeight", cssH);
        screen.put("dpr", physWidth >= 3000 ? 2 : 1);
        screen.put("orientation", "landscape");
        screen.put("scaleMode", scaleMode);
        screen.put("deviceLabel", Build.MODEL + " (Polaris TV 4K)");
        return screen;
    }

    /** M1. The commit hides nonceR until the host has signed its challenge. */
    private void sendHello(int gen) {
        WsClient c = wsClient;
        if (c == null) return;
        try {
            ReceiverHandshake hs = ReceiverHandshake.start(identity);
            pendingHs = hs;
            JSONObject msg = new JSONObject();
            msg.put("type", remoteChannel ? "tv_remote:hello" : "second_screen:hello");
            msg.put("v", ReceiverHandshake.VERSION);
            msg.put("alg", "p256");
            msg.put("publicKeyHex", hs.publicKeyHex());
            msg.put("runtime", "tv");
            msg.put("name", Build.MODEL + " (Polaris TV)");
            msg.put("keyProtection", "keystore");
            msg.put("kex", "p256");
            msg.put("ephPub", hs.ephPub());
            msg.put("commit", hs.commit());
            msg.put("screen", buildScreenJson());
            c.sendText(msg.toString());
        } catch (Exception e) {
            Log.e(TAG, "sendHello error", e);
            onDisconnected("握手失败: " + e.getMessage());
            return;
        }
        if (v2ProbeOnly) {
            mainHandler.postDelayed(() -> {
                if (gen == connGen && pendingHs != null && records == null && !destroyed) {
                    Log.i(TAG, "no challenge from " + sessionAddr + "; using the legacy path");
                    fallBackToLegacy("电脑未响应加密握手");
                }
            }, V2_PROBE_TIMEOUT_MS);
        }
    }

    /** The host does not speak P7: plaintext path, marked as such, unless we paired with this address before. */
    private void fallBackToLegacy(String why) {
        String addr = sessionAddr;
        HostPins.Pin pinned = hostPins.byAddr(addr);
        if (pinned != null) {
            WsClient c = wsClient;
            connGen++;
            if (c != null) c.close();
            refuseDowngrade(pinned);
            return;
        }
        Log.i(TAG, "legacy fallback: " + why);
        connectWebSocket(addr, false, false);
    }

    /** M2 → M3, then everything on this socket is sealed records. */
    private void handleChallenge(JSONObject msg) {
        ReceiverHandshake hs = pendingHs;
        if (hs == null || records != null) return;
        String hostPub = msg.optString("hostPub", "").toLowerCase();
        String hostName = msg.optString("hostName", "");
        String fp = ReceiverHandshake.isP256Hex(hostPub) ? ReceiverHandshake.fingerprint(hostPub) : "";
        HostPins.Pin pinned = hostPins.byPub(hostPub);
        if (remoteChannel && pinned == null) {
            // The remote channel never pairs: only a computer this TV already paired with (as second screen).
            mainHandler.post(() -> leaveMode("这台电脑还没有与本电视配对。请先选「做电脑的副屏」配对一次"));
            return;
        }
        if (pinned == null && !hostPins.isEmpty() && !fp.isEmpty() && !fp.equals(confirmedNewHostFp)) {
            // Another computer while we already trust one: ask before pairing, so nobody can grab the screen silently.
            String addr = sessionAddr;
            WsClient c = wsClient;
            connGen++;
            if (c != null) c.close();
            autoReconnect = false;
            promptAction = PROMPT_NEW_HOST;
            promptHostFp = fp;
            promptHostAddr = addr;
            HostPins.Pin first = hostPins.all().get(0);
            setWaitingStatus("发现新的电脑「" + (hostName.isEmpty() ? addr : hostName) + "」",
                    "指纹 " + fp + " · 本机已与「" + displayHostName(first) + "」配对。按 OK 与新电脑配对，按 → 重新搜索");
            return;
        }
        ReceiverHandshake.Result r = hs.answer(
                msg.optString("hostAlg", ""),
                msg.optString("kex", ""),
                hostPub,
                msg.optString("hostEphPub", ""),
                msg.optString("nonceH", ""),
                msg.optString("sig", ""),
                pinned != null ? pinned.hostPub : "");
        pendingHs = null;
        if (!r.ok) {
            Log.w(TAG, "host challenge refused: " + r.reason);
            WsClient c = wsClient;
            connGen++;
            if (c != null) c.close();
            onDisconnected("电脑身份校验失败（" + r.reason + "）");
            return;
        }
        try {
            records = RecordLayer.forReceiver(r.k, r.tunnelId);
        } catch (Exception e) {
            onDisconnected("密钥派生失败: " + e.getMessage());
            return;
        }
        sessionHostPub = r.hostPub;
        sessionHostName = hostName;
        if (pinned != null) {
            hostPins.touch(r.hostPub, sessionAddr);
            saveHostPins();
        }
        // The code is shown only if the host asks for pairing (pair_pending); a known host admits us directly.
        pendingPairCode = r.code;
        try {
            JSONObject auth = new JSONObject();
            auth.put("type", remoteChannel ? "tv_remote:auth" : "second_screen:auth");
            auth.put("v", ReceiverHandshake.VERSION);
            auth.put("nonceR", r.nonceR);
            auth.put("sig", r.sig);
            WsClient c = wsClient;
            if (c != null) c.sendText(auth.toString());
        } catch (Exception e) {
            Log.e(TAG, "auth send error", e);
        }
        if (remoteChannel) {
            // Purpose binding: the first sealed record on this channel is the start.
            try {
                JSONObject start = new JSONObject();
                start.put("type", "tv_remote:start");
                start.put("mode", "control");
                sendControl(start);
            } catch (Exception ignored) {
            }
            setWaitingStatus("正在请求控制「" + (hostName.isEmpty() ? sessionAddr : hostName) + "」…", "指纹 " + fp);
            mainHandler.post(this::updateHudText);
            return;
        }
        setWaitingStatus("已验证电脑「" + (hostName.isEmpty() ? sessionAddr : hostName) + "」", "指纹 " + fp);
        mainHandler.post(this::updateHudText);
    }

    private volatile String pendingPairCode = "";

    private void saveHostPins() {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_HOST_PINS, hostPins.serialize()).apply();
    }

    private void handleSocketBinary(byte[] data) {
        RecordLayer rl = records;
        if (!v2Socket) {
            handleBinaryFrame(data);
            return;
        }
        if (rl == null) return; // nothing binary may arrive before the handshake
        RecordLayer.Record rec;
        try {
            rec = rl.open(data);
        } catch (Exception e) {
            Log.w(TAG, "record refused: " + e.getMessage());
            WsClient c = wsClient;
            connGen++;
            if (c != null) c.close();
            onDisconnected("加密数据校验失败，正在重连");
            return;
        }
        if (rec.type == RecordLayer.TYPE_CONTROL) {
            handleTextMessage(rec.text(), true);
        } else if (rec.type == RecordLayer.TYPE_BINARY) {
            handleBinaryFrame(rec.plaintext);
        }
    }

    /**
     * The socket's session is over (closed, revoked, rejected, failed): forget the keys and host so a search reports
     * this TV as free and an invite can reconnect it. sessionAddr stays for "press OK to retry".
     */
    private void dropSession() {
        if (control != null && control.isActive()) mainHandler.post(() -> control.stop());
        records = null;
        pendingHs = null;
        sessionHostPub = "";
        activeToken = "";
        pairingShown = false;
    }

    private void handleSocketClosed(int code, String reason) {
        dropSession();
        if (closeHandled) return;
        if (remoteChannel) {
            mainHandler.post(() -> leaveMode(remoteClosedText(code, reason)));
            return;
        }
        if (code == 4403) {
            autoReconnect = false;
            promptAction = PROMPT_RETRY;
            hasRenderedFrame = false;
            releaseMediaCodec();
            setWaitingStatus("电脑拒绝或撤销了本机的副屏接入", "按 OK 重新配对");
            return;
        }
        if (code == 4408) {
            autoReconnect = false;
            promptAction = PROMPT_RETRY;
            hasRenderedFrame = false;
            setWaitingStatus("配对已超时", "按 OK 重新发起配对");
            return;
        }
        if (code == 4401) {
            onDisconnected("电脑未能验证本机身份");
            return;
        }
        onDisconnected("连接已断开 (" + (reason == null || reason.isEmpty() ? String.valueOf(code) : reason) + ")");
    }

    /** Control messages: sealed on a P7 socket, plain text on the legacy path. */
    private void sendControl(JSONObject msg) {
        WsClient c = wsClient;
        if (c == null) return;
        if (v2Socket) {
            RecordLayer rl = records;
            if (rl == null) return;
            synchronized (sendLock) {
                try {
                    c.sendBinary(rl.sealText(msg.toString()));
                } catch (Exception e) {
                    Log.w(TAG, "seal error", e);
                }
            }
        } else {
            c.sendText(msg.toString());
        }
    }

    /** A ready JSON message (ControlInput's input batches), sealed as a type-2 record on the remote channel. */
    private void sendControlJson(String json) {
        WsClient c = wsClient;
        RecordLayer rl = records;
        if (c == null || !remoteChannel || rl == null) return;
        synchronized (sendLock) {
            try {
                c.sendBinary(rl.sealText(json));
            } catch (Exception e) {
                Log.w(TAG, "seal error", e);
            }
        }
    }

    // ---- home / modes ----

    private void showHome(String message) {
        uiMode = UI_HOME;
        if (home != null) home.show(message);
        if (hudBar != null) hudBar.setVisibility(View.GONE);
    }

    private void enterSecondScreen() {
        if (destroyed) return;
        uiMode = UI_SECOND;
        if (home != null) home.hide();
        promptAction = PROMPT_NONE;
        autoReconnect = true;
        setWaitingStatus("正在局域网搜寻 Polaris 电脑...", "作为副屏接入 · 返回键回到首页");
        startDiscoveryAndConnect();
    }

    /** 控制电脑: find computers this TV is paired with that have the remote channel. Home stays up while searching. */
    private void enterRemote() {
        if (destroyed) return;
        uiMode = UI_REMOTE;
        home.setStatus("正在寻找已配对的电脑…");
        ioExecutor.execute(() -> {
            List<Beacon> found = discoverServersViaUdp();
            // The first broadcast after the app starts often gets no answer on this TV (Wi-Fi wake / ARP): once more.
            if (found.isEmpty() && !destroyed) found = discoverServersViaUdp();
            List<Beacon> usable = new ArrayList<>();
            List<String> fps = new ArrayList<>();
            boolean pairedButOld = false;
            for (Beacon b : found) {
                Log.i(TAG, "remote search: " + b.wsBase + " trust=" + b.receiverTrust + " tvRemote=" + b.tvRemote
                        + " fp=" + b.receiverKeyFp + " pinned=" + (hostPins.byFingerprint(b.receiverKeyFp) != null));
                if (!b.receiverTrust || hostPins.byFingerprint(b.receiverKeyFp) == null) continue;
                if (!b.tvRemote) {
                    pairedButOld = true;
                    continue;
                }
                if (fps.contains(b.receiverKeyFp)) continue;
                fps.add(b.receiverKeyFp);
                usable.add(b);
            }
            final boolean old = pairedButOld;
            mainHandler.post(() -> {
                if (destroyed || uiMode != UI_REMOTE || wsClient != null) return;
                synchronized (remoteChoices) {
                    remoteChoices.clear();
                    remoteChoices.addAll(usable);
                }
                if (usable.size() == 1) {
                    connectRemote(usable.get(0));
                } else if (usable.size() > 1) {
                    List<String> names = new ArrayList<>();
                    for (Beacon b : usable) names.add(displayHostName(hostPins.byFingerprint(b.receiverKeyFp)));
                    home.setStatus("选择要控制的电脑");
                    home.showComputers(names);
                } else {
                    uiMode = UI_HOME;
                    if (old) {
                        home.setStatus("已配对的电脑上的 Polaris 版本太旧，不支持电视控制，请先升级");
                    } else if (hostPins.isEmpty()) {
                        home.setStatus("本电视还没有配对电脑：先选「做电脑的副屏」配对一次，再在电脑「已信任设备」里把本电视设为「副屏 + 可控制本机」");
                    } else {
                        home.setStatus("没有找到已配对的电脑。请确认电脑开着 Polaris、和电视在同一个网络");
                    }
                }
            });
        });
    }

    private void connectRemote(Beacon b) {
        if (destroyed) return;
        uiMode = UI_REMOTE;
        home.hide();
        promptAction = PROMPT_NONE;
        autoReconnect = false;
        activeServerWs = b.wsBase;
        setWaitingStatus("正在连接「" + displayHostName(hostPins.byFingerprint(b.receiverKeyFp)) + "」…", "控制电脑 · 返回键回到首页");
        ioExecutor.execute(() -> {
            if (!destroyed && uiMode == UI_REMOTE) connectWebSocket(b.wsBase, true, false);
        });
    }

    /** Ends whatever mode is running (socket, decoder, control) and shows home. Main thread. */
    private void leaveMode(String message) {
        WsClient c = wsClient;
        connGen++;
        wsClient = null;
        if (c != null) c.close();
        if (control != null) control.stop();
        resetConnectionState();
        remoteChannel = false;
        hasRenderedFrame = false;
        synchronized (this) {
            releaseMediaCodec();
        }
        autoReconnect = false;
        promptAction = PROMPT_NONE;
        activeServerWs = "";
        mainHandler.removeCallbacks(hideHudTask);
        mainHandler.removeCallbacks(pingTask);
        hudMessageUntilMs = 0L;
        if (toolbar != null) toolbar.reset("");
        remoteW = 0;
        remoteH = 0;
        applyVideoLayout();
        showHome(message);
    }

    /** A sealed message on the remote channel with at most one field. */
    private void sendRemote(String type, String key, Object value) {
        if (!remoteChannel || records == null) return;
        try {
            JSONObject m = new JSONObject();
            m.put("type", type);
            if (key != null) m.put(key, value);
            sendControl(m);
        } catch (Exception ignored) {
        }
    }

    private void openToolbar() {
        if (toolbar == null || toolbar.isOpen() || control == null || !control.isControlling()) return;
        control.releaseAll(); // keys held for the shortcut that opened it, and anything else, are lifted on the computer
        if (hudBar != null) hudBar.setVisibility(View.GONE);
        toolbar.openBar();
    }

    /**
     * Remote: the video keeps its aspect (等比, letterboxed) or fills the screen (铺满), and the cursor maps into that
     * rect. Everything else: the surface fills the screen.
     */
    private void applyVideoLayout() {
        SurfaceView sv = activeSurfaceView;
        if (sv == null || surfaceContainer == null) return;
        int cw = surfaceContainer.getWidth();
        int ch = surfaceContainer.getHeight();
        FrameLayout.LayoutParams lp;
        android.graphics.Rect rect = null;
        if (uiMode == UI_REMOTE && remoteW > 0 && remoteH > 0 && cw > 0 && ch > 0 && (toolbar == null || !toolbar.isFill())) {
            double scale = Math.min(cw / (double) remoteW, ch / (double) remoteH);
            int w = (int) Math.round(remoteW * scale);
            int h = (int) Math.round(remoteH * scale);
            lp = new FrameLayout.LayoutParams(w, h, Gravity.CENTER);
            rect = new android.graphics.Rect((cw - w) / 2, (ch - h) / 2, (cw - w) / 2 + w, (ch - h) / 2 + h);
        } else {
            lp = new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        }
        sv.setLayoutParams(lp);
        if (control != null) control.setVideoRect(rect);
    }

    /** The user leaves control (double BACK, HOME): lift everything on the computer, say stop, go home. */
    private void stopRemote(String message) {
        if (control != null && control.isActive()) control.releaseAll();
        if (remoteChannel && records != null) {
            try {
                JSONObject stop = new JSONObject();
                stop.put("type", "tv_remote:stop");
                sendControl(stop);
            } catch (Exception ignored) {
            }
        }
        leaveMode(message);
    }

    private static String remoteDeniedText(String reason) {
        switch (reason) {
            case "not-paired": return "这台电脑还没有与本电视配对。请先选「做电脑的副屏」配对一次";
            case "not-allowed": return "这台电脑没有允许本电视控制：在电脑「网络 → 已信任设备」里把本电视设为「副屏 + 可控制本机」";
            case "disabled": return "这台电脑关闭了「允许电视控制本设备」";
            case "busy": return "另一台电视正在控制这台电脑";
            case "unsupported-platform": return "电视控制暂只支持 macOS 电脑";
            case "unsupported": return "这台电脑的 Polaris 版本不支持电视控制";
            case "not-a-tv": return "电脑没有把本机识别为电视，请重新配对";
            default: return "电脑拒绝了控制请求" + (reason.isEmpty() ? "" : "（" + reason + "）");
        }
    }

    private static String remoteEndedText(String reason) {
        switch (reason) {
            case "local-user": return "电脑上的用户结束了控制";
            case "revoked": return "电脑撤销了本电视的控制权限";
            case "disabled": return "电脑关闭了电视控制";
            case "receiver-stopped": return "已退出控制";
            case "stream-ended": return "电脑的画面采集已停止";
            case "replaced": return "本电视在别处重新连接了这台电脑";
            case "switched-to-second-screen": return "本电视已切换为这台电脑的副屏";
            default: return "控制已结束";
        }
    }

    private static String remoteClosedText(int code, String reason) {
        if (code == 4403) return "电脑拒绝了本电视（未配对或没有控制权限）";
        if (code == 4409) return "本电视的连接被替换或已切换为副屏";
        if (code == 4408) return "连接超时";
        if (code == 4401) return "电脑未能验证本机身份";
        return "与电脑的连接已断开" + (reason == null || reason.isEmpty() ? "" : "（" + reason + "）");
    }

    private void handleRemoteState(JSONObject msg) {
        if (uiMode != UI_REMOTE || destroyed) return;
        String state = msg.optString("state");
        String reason = msg.optString("reason", "");
        if ("pending".equals(state)) {
            setWaitingStatus("正在请求控制「" + (sessionHostName.isEmpty() ? sessionAddr : sessionHostName) + "」…", "电脑正在准备画面");
            return;
        }
        if ("denied".equals(state)) {
            closeHandled = true;
            leaveMode(remoteDeniedText(reason));
            return;
        }
        if ("ended".equals(state)) {
            closeHandled = true;
            leaveMode(remoteEndedText(reason));
            return;
        }
        if (!"granted".equals(state)) return;
        JSONObject sess = msg.optJSONObject("session");
        String sid = sess != null ? sess.optString("sid", "") : "";
        if (sid.isEmpty()) return;
        String mode = msg.optString("mode", "view");
        int w = sess.optInt("width", 1920);
        int h = sess.optInt("height", 1080);
        String hn = msg.optString("hostName", "");
        if (!hn.isEmpty()) sessionHostName = hn;
        boolean fresh = !control.isActive() || !sid.equals(control.token());
        boolean resized = !fresh && (w != remoteW || h != remoteH);
        if (fresh || resized) {
            // A new stream (new session, or the computer restarted it at another size / display): new decoder.
            synchronized (this) {
                releaseMediaCodec();
            }
        }
        if (fresh) {
            hasRenderedFrame = false;
            toolbar.reset(sessionHostName);
            mainHandler.removeCallbacks(pingTask);
            mainHandler.post(pingTask);
        }
        remoteW = w;
        remoteH = h;
        applyVideoLayout();
        activeToken = sid;
        control.start(sid, mode, w, h);
        if (resized) {
            requestKeyframe(true);
            return;
        }
        String who = sessionHostName.isEmpty() ? "电脑" : "「" + sessionHostName + "」";
        if (fresh) setWaitingStatus("已接入" + who, "已加密 · 正在拉取首帧...");
        if ("control".equals(mode)) {
            showHudMessage("正在控制" + who + " · 鼠标移到顶边或 Ctrl+Alt+G 打开工具栏", 5000);
        } else {
            showHudMessage("正在观看" + who + "（电脑设为仅观看）· 连按两次遥控器返回键退出", 5000);
        }
        requestKeyframe(true);
    }

    private void showHudMessage(String text, long ms) {
        mainHandler.post(() -> {
            if (destroyed || hudBar == null) return;
            hudMessageUntilMs = System.currentTimeMillis() + ms;
            hudBar.setText(TvTheme.keycaps(this, text));
            hudBar.setVisibility(View.VISIBLE);
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, ms);
        });
    }

    private static boolean isPhysicalKeyboard(KeyEvent e) {
        InputDevice d = e.getDevice();
        return d != null && d.getKeyboardType() == InputDevice.KEYBOARD_TYPE_ALPHABETIC;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        boolean fromMouse = (e.getSource() & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE;
        boolean back = e.getKeyCode() == KeyEvent.KEYCODE_BACK && !fromMouse;
        if (uiMode == UI_REMOTE && control != null && control.isActive()) {
            // Toolbar: Ctrl+Alt+G (keyboard) or the remote's MENU key toggles it; while open it takes every key.
            boolean toggle = (e.getKeyCode() == KeyEvent.KEYCODE_G && e.isCtrlPressed() && e.isAltPressed())
                    || (e.getKeyCode() == KeyEvent.KEYCODE_MENU && !isPhysicalKeyboard(e));
            if (toggle && control.isControlling()) {
                if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) {
                    if (toolbar.isOpen()) toolbar.close();
                    else openToolbar();
                }
                return true;
            }
            if (toolbar.isOpen()) return toolbar.onKey(e);
            if (back) {
                // The TV remote's BACK (never the keyboard's keys): twice within 1.5 s leaves control.
                if (e.getAction() == KeyEvent.ACTION_UP) {
                    long now = System.currentTimeMillis();
                    if (now - lastBackAtMs < 1500L) {
                        lastBackAtMs = 0L;
                        stopRemote("已退出控制");
                    } else {
                        lastBackAtMs = now;
                        showHudMessage("再按一次返回键退出控制", 1500);
                    }
                }
                return true;
            }
            if (control.isControlling()) return control.onKey(e);
            return super.dispatchKeyEvent(e);
        }
        if (back && uiMode != UI_HOME) {
            if (e.getAction() == KeyEvent.ACTION_UP) {
                if (uiMode == UI_REMOTE) stopRemote("");
                else leaveMode("");
            }
            return true;
        }
        if (back && uiMode == UI_HOME && home != null && e.getAction() == KeyEvent.ACTION_UP) {
            // Leave the computer list first, then the app.
            boolean listing;
            synchronized (remoteChoices) {
                listing = !remoteChoices.isEmpty();
                remoteChoices.clear();
            }
            if (listing) {
                showHome("");
                return true;
            }
        }
        return super.dispatchKeyEvent(e);
    }

    private void sendJoinOrResize(String msgType) {
        if (wsClient == null || remoteChannel) return;
        // A P7 receiver joins through the handshake; it only ever sends resize afterwards.
        if (v2Socket && !"second_screen:resize".equals(msgType)) return;
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", msgType);
            msg.put("token", activeToken);
            msg.put("screen", buildScreenJson());
            sendControl(msg);
        } catch (Exception e) {
            Log.e(TAG, "sendJoinOrResize error", e);
        }
    }

    private void handleTextMessage(String text, boolean sealed) {
        try {
            JSONObject msg = new JSONObject(text);
            String type = msg.optString("type");
            if (v2Socket && !sealed) {
                // Before M3 only the challenge and refusals come in clear; after it, plain text is ignored.
                if (records != null) return;
                if (remoteChannel) {
                    if ("tv_remote:challenge".equals(type)) {
                        handleChallenge(msg);
                    } else if ("tv_remote:error".equals(type)) {
                        closeHandled = true;
                        String why = msg.optString("message", "");
                        mainHandler.post(() -> leaveMode("电脑拒绝了连接" + (why.isEmpty() ? "" : "（" + why + "）")));
                    }
                    return;
                }
                if ("second_screen:challenge".equals(type)) {
                    handleChallenge(msg);
                } else if ("second_screen:joined".equals(type) && "V2_UNSUPPORTED".equals(msg.optString("error"))) {
                    fallBackToLegacy("电脑不支持加密副屏");
                } else if ("second_screen:error".equals(type)) {
                    setWaitingStatus("电脑拒绝了握手", msg.optString("message", ""));
                }
                return;
            }
            if (remoteChannel) {
                if ("tv_remote:state".equals(type)) {
                    mainHandler.post(() -> handleRemoteState(msg));
                } else if ("tv_remote:info".equals(type)) {
                    mainHandler.post(() -> {
                        if (toolbar == null || uiMode != UI_REMOTE) return;
                        toolbar.setInfo(msg.optInt("width"), msg.optInt("height"), msg.optInt("fps"), msg.optInt("bitrateKbps"),
                                msg.optString("quality", ""), msg.optInt("displayIndex"), msg.optInt("displayCount", 1),
                                msg.optString("displayName", ""), msg.optBoolean("swapCtrlCmd", true));
                    });
                } else if ("tv_remote:pong".equals(type)) {
                    long t = msg.optLong("t", -1L);
                    if (t >= 0) {
                        int rtt = (int) Math.max(0L, android.os.SystemClock.elapsedRealtime() - t);
                        mainHandler.post(() -> {
                            if (toolbar != null) toolbar.setRtt(rtt);
                        });
                    }
                } else if ("tv_remote:toast".equals(type)) {
                    String toast = msg.optString("message", "");
                    if (!toast.isEmpty()) showHudMessage(toast, 4000);
                }
                return;
            }
            if ("second_screen:pair_pending".equals(type)) {
                pairingShown = true;
                String code = pendingPairCode;
                setWaitingStatus("配对码  " + spaced(code),
                        "请在电脑「" + (sessionHostName.isEmpty() ? sessionAddr : sessionHostName) + "」上核对此配对码并点击允许");
                return;
            }
            if ("second_screen:pair_result".equals(type)) {
                pairingShown = false;
                if (msg.optBoolean("ok")) {
                    String name = msg.optString("hostName", sessionHostName);
                    if (!name.isEmpty()) sessionHostName = name;
                    hostPins.pin(sessionHostPub, sessionHostName, sessionAddr, System.currentTimeMillis());
                    saveHostPins();
                    confirmedNewHostFp = "";
                    setWaitingStatus("已与「" + (sessionHostName.isEmpty() ? sessionAddr : sessionHostName) + "」配对",
                            "等待电脑开启无线副屏...");
                } else {
                    closeHandled = true;
                    dropSession();
                    autoReconnect = false;
                    promptAction = PROMPT_RETRY;
                    setWaitingStatus("电脑拒绝了配对", "按 OK 重新发起配对");
                }
                return;
            }
            if ("second_screen:joined".equals(type)) {
                if (msg.optBoolean("ok")) {
                    JSONObject sess = msg.optJSONObject("session");
                    if (sess != null) {
                        activeToken = sess.optString("token", "");
                    }
                    legacySession = !v2Socket;
                    setWaitingStatus("已接入 Polaris 4K 副屏", v2Socket ? "已加密 · 正在拉取首帧..." : "旧版连接 · 未加密 · 正在拉取首帧...");
                    requestKeyframe();
                    mainHandler.post(this::updateHudText);
                } else if (!v2Socket && "UPGRADE_REQUIRED".equals(msg.optString("error"))) {
                    closeHandled = true;
                    dropSession();
                    autoReconnect = false;
                    promptAction = PROMPT_RETRY;
                    setWaitingStatus("电脑要求加密副屏", "这台电脑已关闭旧版接收端，请升级后按 OK 重试");
                } else {
                    activeToken = "";
                    String legacyCode = msg.optString("pairCode", "");
                    if (!v2Socket && !legacyCode.isEmpty()) {
                        setWaitingStatus("配对码  " + spaced(legacyCode) + "（旧版 · 未加密）", "请在电脑上核对此配对码并点击允许");
                    } else {
                        setWaitingStatus("等待 Mac 端开启「无线副屏」...", "开启后电视将自动上屏");
                    }
                    // A P7 receiver stays parked on the host and is attached when a session starts.
                    if (!v2Socket) {
                        mainHandler.postDelayed(() -> {
                            if (!destroyed && wsClient != null && !v2Socket) sendJoinOrResize("second_screen:join");
                        }, 2000);
                    }
                }
            } else if ("second_screen:reconfigured".equals(type)) {
                if (surfaceMode == MODE_CODEC) {
                    synchronized (this) {
                        releaseMediaCodec();
                    }
                    requestKeyframe(true);
                }
                mainHandler.post(this::updateHudText);
            } else if ("second_screen:closed".equals(type)) {
                activeToken = "";
                hasRenderedFrame = false;
                releaseMediaCodec();
                if ("revoked".equals(msg.optString("reason"))) {
                    closeHandled = true;
                    dropSession();
                    autoReconnect = false;
                    promptAction = PROMPT_RETRY;
                    setWaitingStatus("电脑已撤销本机的副屏配对", "按 OK 重新配对");
                    return;
                }
                setWaitingStatus("Mac 已关闭无线副屏", "再次开启副屏后将自动重连...");
                if (!v2Socket) {
                    mainHandler.postDelayed(() -> {
                        if (!destroyed && wsClient != null && !v2Socket) sendJoinOrResize("second_screen:join");
                    }, 2000);
                }
            } else if ("second_screen:error".equals(type)) {
                setWaitingStatus("宿主机采集异常", msg.optString("message", "请检查 Mac 屏幕录制权限"));
            } else if ("second_screen:frame".equals(type)) {
                String b64 = msg.optString("base64", "");
                String dataUrl = msg.optString("dataUrl", "");
                if (b64.isEmpty() && dataUrl.contains(",")) {
                    b64 = dataUrl.substring(dataUrl.indexOf(',') + 1);
                }
                if (!b64.isEmpty()) {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    enqueueJpegDecode(raw, 0, raw.length);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "handleTextMessage error", e);
        }
    }

    private void handleBinaryFrame(byte[] data) {
        if (data == null || data.length <= 6) return;
        int packetType = data[0] & 0xFF;
        int codecId = data[1] & 0xFF;

        if (packetType == 3 || codecId == 3) {
            activeCodecLabel = "JPEG 真 4K 图层";
            enqueueJpegDecode(data, 6, data.length - 6);
            return;
        }

        if (packetType == 1 || packetType == 2) {
            String mime = (codecId == 2) ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
            activeCodecLabel = (codecId == 2) ? "H.265 硬解" : "H.264 硬解";
            decodeHardwareVideoFrame(mime, packetType == 1, data, 6, data.length - 6);
        }
    }

    private void enqueueJpegDecode(byte[] buf, int off, int len) {
        if (surfaceMode != MODE_JPEG) {
            requestSurfaceModeSwitch(MODE_JPEG);
            return;
        }
        byte[] copy = new byte[len];
        System.arraycopy(buf, off, copy, 0, len);
        pendingJpeg.set(copy);
        if (jpegDecodeScheduled) return;
        jpegDecodeScheduled = true;
        decodeExecutor.execute(() -> {
            while (!destroyed) {
                byte[] next = pendingJpeg.getAndSet(null);
                if (next == null) {
                    jpegDecodeScheduled = false;
                    if (pendingJpeg.get() == null) break;
                    jpegDecodeScheduled = true;
                    continue;
                }
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inScaled = false;
                opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                Bitmap bmp = BitmapFactory.decodeByteArray(next, 0, next.length, opts);
                if (bmp != null) {
                    try {
                        drawBitmapDirectTo4kSurface(bmp);
                    } finally {
                        bmp.recycle();
                    }
                }
                sendBinaryAck();
            }
        });
    }

    private void drawBitmapDirectTo4kSurface(Bitmap bmp) {
        final int bw = bmp.getWidth();
        final int bh = bmp.getHeight();
        synchronized (surfaceLock) {
            if (destroyed || surfaceMode != MODE_JPEG || !surfaceReady || activeSurfaceView == null) {
                return;
            }
            SurfaceHolder holder = activeSurfaceView.getHolder();
            if (fixedSurfaceW != bw || fixedSurfaceH != bh) {
                fixedSurfaceW = bw;
                fixedSurfaceH = bh;
                mainHandler.post(() -> {
                    synchronized (surfaceLock) {
                        if (!destroyed && surfaceMode == MODE_JPEG && activeSurfaceView != null) {
                            activeSurfaceView.getHolder().setFixedSize(bw, bh);
                        }
                    }
                });
            }
            Surface surface = holder.getSurface();
            if (surface == null || !surface.isValid()) return;

            Canvas canvas = null;
            try {
                canvas = surface.lockHardwareCanvas();
            } catch (Throwable t) {
                try {
                    canvas = holder.lockCanvas();
                } catch (Throwable ignored) {
                }
            }
            if (canvas == null) return;
            try {
                int cw = canvas.getWidth();
                int ch = canvas.getHeight();
                if (cw > 0 && ch > 0) {
                    if (renderWidth != cw || renderHeight != ch) {
                        renderWidth = cw;
                        renderHeight = ch;
                        Log.i(TAG, "SurfaceView JPEG canvas size=" + cw + "x" + ch + " bitmap=" + bw + "x" + bh);
                    }
                    canvas.drawBitmap(bmp, null, new Rect(0, 0, cw, ch), blitPaint);
                }
            } finally {
                try {
                    surface.unlockCanvasAndPost(canvas);
                } catch (Throwable ignored) {
                }
            }
        }
        mainHandler.post(this::markFrameRendered);
    }

    private static final class ParsedAnnexB {
        byte[] csd0;
        byte[] csd1;
        byte[] slices;
    }

    private static int findStartCode(byte[] buf, int from, int end, int[] scLenOut) {
        for (int i = from; i <= end - 3; i++) {
            if (buf[i] == 0 && buf[i + 1] == 0) {
                if (buf[i + 2] == 1) {
                    scLenOut[0] = 3;
                    return i;
                }
                if (i <= end - 4 && buf[i + 2] == 0 && buf[i + 3] == 1) {
                    scLenOut[0] = 4;
                    return i;
                }
            }
        }
        return -1;
    }

    private static ParsedAnnexB parseAnnexB(byte[] buf, int off, int len, boolean isHevc) {
        ParsedAnnexB out = new ParsedAnnexB();
        ByteArrayOutputStream csd0Buf = new ByteArrayOutputStream();
        ByteArrayOutputStream csd1Buf = new ByteArrayOutputStream();
        ByteArrayOutputStream sliceBuf = new ByteArrayOutputStream();
        int end = off + len;
        int[] scLen = new int[1];
        int pos = findStartCode(buf, off, end, scLen);
        while (pos >= 0 && pos < end) {
            int nalStart = pos + scLen[0];
            int[] nextScLen = new int[1];
            int nextPos = findStartCode(buf, nalStart, end, nextScLen);
            int nalEnd = (nextPos >= 0) ? nextPos : end;
            int nalLen = nalEnd - nalStart;
            if (nalLen > 0) {
                int hdr = buf[nalStart] & 0xFF;
                if (isHevc) {
                    int nalType = (hdr >> 1) & 0x3F;
                    if (nalType == 32 || nalType == 33 || nalType == 34) {
                        csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(1);
                        csd0Buf.write(buf, nalStart, nalLen);
                    } else {
                        sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(1);
                        sliceBuf.write(buf, nalStart, nalLen);
                    }
                } else {
                    int nalType = hdr & 0x1F;
                    if (nalType == 7) {
                        csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(1);
                        csd0Buf.write(buf, nalStart, nalLen);
                    } else if (nalType == 8) {
                        csd1Buf.write(0); csd1Buf.write(0); csd1Buf.write(0); csd1Buf.write(1);
                        csd1Buf.write(buf, nalStart, nalLen);
                    } else {
                        sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(1);
                        sliceBuf.write(buf, nalStart, nalLen);
                    }
                }
            }
            pos = nextPos;
            scLen[0] = nextScLen[0];
        }
        if (csd0Buf.size() > 0) out.csd0 = csd0Buf.toByteArray();
        if (csd1Buf.size() > 0) out.csd1 = csd1Buf.toByteArray();
        out.slices = sliceBuf.size() > 0 ? sliceBuf.toByteArray() : null;
        return out;
    }

    private void drainCodecOutputs(long firstTimeoutUs) {
        if (mediaCodec == null) return;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long timeoutUs = firstTimeoutUs;
        while (true) {
            int outIdx = mediaCodec.dequeueOutputBuffer(info, timeoutUs);
            timeoutUs = 0L;
            if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                MediaFormat outFmt = mediaCodec.getOutputFormat();
                int ow = outFmt.getInteger(MediaFormat.KEY_WIDTH);
                int oh = outFmt.getInteger(MediaFormat.KEY_HEIGHT);
                if (outFmt.containsKey("crop-right") && outFmt.containsKey("crop-left")) {
                    ow = outFmt.getInteger("crop-right") - outFmt.getInteger("crop-left") + 1;
                }
                if (outFmt.containsKey("crop-bottom") && outFmt.containsKey("crop-top")) {
                    oh = outFmt.getInteger("crop-bottom") - outFmt.getInteger("crop-top") + 1;
                }
                renderWidth = ow;
                renderHeight = oh;
                Log.i(TAG, "MediaCodec output format=" + ow + "x" + oh);
                mainHandler.post(this::updateHudText);
            } else if (outIdx >= 0) {
                mediaCodec.releaseOutputBuffer(outIdx, true);
                mainHandler.post(this::markFrameRendered);
            } else {
                break;
            }
        }
    }

    private synchronized void decodeHardwareVideoFrame(String mime, boolean isKey, byte[] buf, int off, int len) {
        if (surfaceMode != MODE_CODEC) {
            requestSurfaceModeSwitch(MODE_CODEC);
            return;
        }
        Surface surface;
        synchronized (surfaceLock) {
            if (!surfaceReady || activeSurfaceView == null) return;
            surface = activeSurfaceView.getHolder().getSurface();
            if (surface == null || !surface.isValid()) return;
        }

        try {
            boolean isHevc = MediaFormat.MIMETYPE_VIDEO_HEVC.equals(mime);
            ParsedAnnexB parsed = isKey ? parseAnnexB(buf, off, len, isHevc) : null;
            boolean csdChanged = false;
            if (parsed != null && parsed.csd0 != null) {
                if (!Arrays.equals(parsed.csd0, lastCsd0) || !Arrays.equals(parsed.csd1, lastCsd1)) {
                    csdChanged = true;
                }
            }

            if (mediaCodec == null || !mime.equals(configuredMime) || csdChanged) {
                if (!isKey) {
                    requestKeyframe(false);
                    return;
                }
                releaseMediaCodec();
                int initW = Math.max(3840, physWidth);
                int initH = Math.max(2160, physHeight);
                MediaFormat fmt = MediaFormat.createVideoFormat(mime, initW, initH);
                fmt.setInteger(MediaFormat.KEY_MAX_WIDTH, initW);
                fmt.setInteger(MediaFormat.KEY_MAX_HEIGHT, initH);
                fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4 * 1024 * 1024);
                if (parsed != null && parsed.csd0 != null) {
                    fmt.setByteBuffer("csd-0", ByteBuffer.wrap(parsed.csd0));
                    lastCsd0 = parsed.csd0;
                }
                if (parsed != null && parsed.csd1 != null) {
                    fmt.setByteBuffer("csd-1", ByteBuffer.wrap(parsed.csd1));
                    lastCsd1 = parsed.csd1;
                }
                if (Build.VERSION.SDK_INT >= 30) {
                    fmt.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
                }
                MediaCodec dec = MediaCodec.createDecoderByType(mime);
                dec.configure(fmt, surface, null, 0);
                dec.start();
                mediaCodec = dec;
                configuredMime = mime;
                seenKeyframe = false;
                Log.i(TAG, "MediaCodec configured mime=" + mime
                        + " csd0=" + (lastCsd0 != null ? lastCsd0.length : 0)
                        + " csd1=" + (lastCsd1 != null ? lastCsd1.length : 0));
            }

            if (!seenKeyframe) {
                if (!isKey) {
                    requestKeyframe(false);
                    return;
                }
                seenKeyframe = true;
            }

            byte[] feedArr = (isKey && parsed != null && parsed.slices != null && lastCsd0 != null)
                    ? parsed.slices
                    : buf;
            int feedOff = (feedArr == buf) ? off : 0;
            int feedLen = (feedArr == buf) ? len : feedArr.length;

            // Drain any finished output buffers first so input slots stay free on MediaTek OMX decoders
            drainCodecOutputs(0L);

            int inIdx = mediaCodec.dequeueInputBuffer(20000);
            if (inIdx < 0) {
                drainCodecOutputs(4000L);
                inIdx = mediaCodec.dequeueInputBuffer(20000);
            }
            if (inIdx < 0) {
                // NEVER silently skip a P-frame and keep decoding later P-frames (causes macroblock garble!)
                Log.w(TAG, "MediaCodec input buffer busy; waiting for fresh keyframe");
                seenKeyframe = false;
                requestKeyframe(false);
                return;
            }

            ByteBuffer inBuf = mediaCodec.getInputBuffer(inIdx);
            if (inBuf == null || inBuf.capacity() < feedLen) {
                mediaCodec.queueInputBuffer(inIdx, 0, 0, videoPtsUs, 0);
                Log.w(TAG, "MediaCodec input buffer too small: cap=" + (inBuf != null ? inBuf.capacity() : 0) + " need=" + feedLen);
                seenKeyframe = false;
                requestKeyframe(false);
                return;
            }
            inBuf.clear();
            inBuf.put(feedArr, feedOff, feedLen);
            videoPtsUs += 16666L;
            mediaCodec.queueInputBuffer(
                    inIdx,
                    0,
                    feedLen,
                    videoPtsUs,
                    isKey ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0
            );

            long drainTimeoutUs = (isKey || !hasRenderedFrame) ? 16000L : 2000L;
            drainCodecOutputs(drainTimeoutUs);
        } catch (Throwable t) {
            Log.e(TAG, "MediaCodec decode error", t);
            releaseMediaCodec();
            requestKeyframe(true);
        }
    }

    private void sendBinaryAck() {
        WsClient c = wsClient;
        if (c == null || remoteChannel) return;
        if (!v2Socket) {
            c.sendBinary(new byte[]{(byte) 0xAC});
            return;
        }
        RecordLayer rl = records;
        if (rl == null) return;
        // Seal and enqueue under one lock: the host accepts only the next counter.
        synchronized (sendLock) {
            try {
                c.sendBinary(rl.seal(RecordLayer.TYPE_BINARY, new byte[]{(byte) 0xAC}));
            } catch (Exception e) {
                Log.w(TAG, "ack seal error", e);
            }
        }
    }

    private static String spaced(String code) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < code.length(); i++) {
            if (i > 0) sb.append(' ');
            sb.append(code.charAt(i));
        }
        return sb.toString();
    }

    private void requestKeyframe() {
        requestKeyframe(false);
    }

    private void requestKeyframe(boolean force) {
        WsClient c = wsClient;
        if (c == null || activeToken.isEmpty()) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastKeyframeReqMs < 350L) return;
        lastKeyframeReqMs = now;
        try {
            JSONObject msg = new JSONObject();
            if (remoteChannel) {
                msg.put("type", "tv_remote:request_keyframe");
                msg.put("sid", activeToken);
            } else {
                msg.put("type", "second_screen:request_keyframe");
                msg.put("token", activeToken);
            }
            sendControl(msg);
        } catch (Exception ignored) {
        }
    }

    private void markFrameRendered() {
        if (!hasRenderedFrame) {
            hasRenderedFrame = true;
            waitingOverlay.setVisibility(View.GONE);
            updateHudText();
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, 3500);
        }
        long now = System.currentTimeMillis();
        if (fpsWindowStartMs == 0L) fpsWindowStartMs = now;
        fpsCounter++;
        if (now - fpsWindowStartMs >= 1000L) {
            currentFps = fpsCounter;
            fpsCounter = 0;
            fpsWindowStartMs = now;
            updateHudText();
        }
    }

    private void updateHudText() {
        if (hudBar == null) return;
        if (System.currentTimeMillis() < hudMessageUntilMs) return;
        String host = activeServerWs.replace("ws://", "").replace("wss://", "");
        if (host.isEmpty()) host = "发现中";
        int w = renderWidth > 0 ? renderWidth : physWidth;
        int h = renderHeight > 0 ? renderHeight : physHeight;
        String security = records != null ? " · 已加密" : (legacySession ? " · 旧版连接 · 未加密" : "");
        String hostLabel = sessionHostName.isEmpty() ? host : sessionHostName;
        hudBar.setText("Polaris TV · " + w + "×" + h + " · " + currentFps + " FPS · " + activeCodecLabel + security + " · " + hostLabel);
    }

    private void setWaitingStatus(String title, String sub) {
        mainHandler.post(() -> {
            if (destroyed) return;
            if (!hasRenderedFrame) {
                waitingOverlay.setVisibility(View.VISIBLE);
            }
            waitingOverlay.set(title, sub);
            updateHudText();
        });
    }

    private void onDisconnected(String reason) {
        if (remoteChannel) {
            dropSession();
            mainHandler.post(() -> leaveMode(reason));
            return;
        }
        dropSession();
        hasRenderedFrame = false;
        releaseMediaCodec();
        if (!autoReconnect) {
            // Waiting for the user (new host, rejection, revocation): keep the prompt that is on screen.
            return;
        }
        setWaitingStatus(reason, "2 秒后自动重连 Polaris 宿主机...");
        reconnectSoon(2000);
    }

    private void reconnectSoon(long delayMs) {
        if (destroyed) return;
        mainHandler.postDelayed(() -> {
            if (!destroyed && uiMode == UI_SECOND) startDiscoveryAndConnect();
        }, delayMs);
    }

    private void releaseMediaCodec() {
        seenKeyframe = false;
        configuredMime = "";
        lastCsd0 = null;
        lastCsd1 = null;
        if (mediaCodec != null) {
            try { mediaCodec.stop(); } catch (Throwable ignored) {}
            try { mediaCodec.release(); } catch (Throwable ignored) {}
            mediaCodec = null;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        // Home (focus moves between the two entries) and remote use no second-screen shortcuts.
        if (uiMode != UI_SECOND) return super.onKeyDown(keyCode, event);
        if ((keyCode == KeyEvent.KEYCODE_DPAD_CENTER || keyCode == KeyEvent.KEYCODE_ENTER) && promptAction != PROMPT_NONE) {
            int action = promptAction;
            promptAction = PROMPT_NONE;
            autoReconnect = true;
            if (action == PROMPT_NEW_HOST) {
                confirmedNewHostFp = promptHostFp;
                activeServerWs = promptHostAddr;
            }
            startDiscoveryAndConnect();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_LEFT) {
            forgetCurrentHost();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER
                || keyCode == KeyEvent.KEYCODE_ENTER
                || keyCode == KeyEvent.KEYCODE_MENU) {
            hudPinned = !hudPinned;
            hudBar.setVisibility(hudPinned ? View.VISIBLE : View.GONE);
            updateHudText();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_DOWN) {
            scalePresetIndex = (scalePresetIndex + 1) % 3;
            sendJoinOrResize("second_screen:resize");
            hudBar.setVisibility(View.VISIBLE);
            updateHudText();
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, 3000);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) {
            activeServerWs = "";
            promptAction = PROMPT_NONE;
            autoReconnect = true;
            startDiscoveryAndConnect();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /** "Forget this computer": press ← twice within 3 s. The next connection pairs again from scratch. */
    private void forgetCurrentHost() {
        String pub = sessionHostPub;
        HostPins.Pin pin = pub.isEmpty() ? hostPins.byAddr(sessionAddr) : hostPins.byPub(pub);
        if (pin == null) {
            setWaitingStatus("当前没有已配对的电脑", "← 连按两次可忘记当前配对的电脑");
            return;
        }
        long now = System.currentTimeMillis();
        if (now - forgetArmedAtMs > 3000L) {
            forgetArmedAtMs = now;
            hudBar.setVisibility(View.VISIBLE);
            hudBar.setText(TvTheme.keycaps(this, "再按一次 ← 忘记「" + displayHostName(pin) + "」，之后需要重新核对配对码"));
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, 3000);
            return;
        }
        forgetArmedAtMs = 0L;
        hostPins.forget(pin.hostPub);
        saveHostPins();
        WsClient c = wsClient;
        connGen++;
        if (c != null) c.close();
        wsClient = null;
        resetConnectionState();
        hasRenderedFrame = false;
        releaseMediaCodec();
        autoReconnect = false;
        promptAction = PROMPT_RETRY;
        setWaitingStatus("已忘记「" + displayHostName(pin) + "」", "按 OK 重新搜索并配对");
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        boolean needKeyframe = false;
        synchronized (surfaceLock) {
            surfaceReady = true;
            needKeyframe = (surfaceMode == MODE_CODEC);
        }
        if (needKeyframe) {
            requestKeyframe();
        }
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        synchronized (surfaceLock) {
            surfaceReady = true;
        }
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        synchronized (surfaceLock) {
            surfaceReady = false;
            releaseMediaCodec();
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        DatagramSocket responder = tvResponder;
        if (responder != null) responder.close();
        mainHandler.removeCallbacksAndMessages(null);
        if (wsClient != null) wsClient.close();
        synchronized (surfaceLock) {
            surfaceReady = false;
            releaseMediaCodec();
        }
        ioExecutor.shutdownNow();
        decodeExecutor.shutdownNow();
        super.onDestroy();
    }
}
