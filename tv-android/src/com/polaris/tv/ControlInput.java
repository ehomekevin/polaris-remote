package com.polaris.tv;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.os.Handler;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;

import java.util.ArrayList;
import java.util.List;

/**
 * TV control mode (networking.md D4b): this TV controls the computer's main screen with a USB mouse and keyboard.
 *
 * The mouse is captured (pointer capture), so the TV system cursor is gone and moves arrive as deltas; we keep our own
 * cursor in stream coordinates (0..1), draw it on top of the video, and send compact events (InputMapper) to the
 * computer in batches, at most one batch per 16 ms. Main thread only.
 */
public final class ControlInput {
    public interface Sender {
        void sendControlJson(String json);
    }

    /** The TV's own toolbar: while it is open the mouse stays on the TV (screen pixels) and nothing goes out. */
    public interface Local {
        boolean toolbarOpen();

        void onToolbarPointer(float x, float y, boolean click);

        /** The cursor rested at the top edge: open the toolbar. */
        void onTopEdge();
    }

    private static final long TOP_EDGE_MS = 350L;

    private static final long FLUSH_MS = 16L;
    private static final long DOUBLE_CLICK_MS = 400L;
    private static final int WHEEL_PIXELS_PER_UNIT = 60;

    private final Handler handler;
    private final Sender sender;
    private final CursorView cursor;

    private boolean active = false;
    private String mode = "";
    private String token = "";
    private long seq = 0L;
    private double x = 0.5;
    private double y = 0.5;
    private int streamW = 1920;
    private int streamH = 1080;
    private int buttons = 0;
    private int lastDownButton = 0;
    private long lastDownAt = 0L;
    private int clicks = 0;
    private final List<String> pending = new ArrayList<>();
    private boolean lastPendingIsMove = false;
    private boolean flushScheduled = false;

    private final Runnable flushTask = this::flush;
    private Local local;
    private boolean atTop = false;
    private final Runnable topEdgeTask = () -> {
        if (atTop && isControlling() && local != null && !local.toolbarOpen()) local.onTopEdge();
    };

    public ControlInput(Context ctx, Handler handler, Sender sender) {
        this.handler = handler;
        this.sender = sender;
        this.cursor = new CursorView(ctx);
        cursor.setFocusable(true);
        cursor.setFocusableInTouchMode(true);
        cursor.setVisibility(View.GONE);
        cursor.setOnCapturedPointerListener((v, e) -> {
            onCapturedPointer(e);
            return true;
        });
    }

    public void setLocal(Local local) {
        this.local = local;
    }

    /** Where the video is drawn (letterboxed or filled); the cursor maps 0..1 into it. Null = the whole view. */
    public void setVideoRect(android.graphics.Rect r) {
        cursor.setVideoRect(r);
    }

    /** The overlay view (full screen, on top of the video). It also holds pointer capture. */
    public View view() {
        return cursor;
    }

    public boolean isActive() {
        return active;
    }

    public boolean isControlling() {
        return active && "control".equals(mode);
    }

    public String token() {
        return token;
    }

    public void start(String token, String mode, int streamW, int streamH) {
        boolean fresh = !active || !token.equals(this.token);
        this.active = true;
        this.token = token;
        this.streamW = streamW > 0 ? streamW : 1920;
        this.streamH = streamH > 0 ? streamH : 1080;
        if (fresh) {
            seq = 0L;
            x = 0.5;
            y = 0.5;
            buttons = 0;
            pending.clear();
            lastPendingIsMove = false;
        }
        setMode(mode);
    }

    public void setMode(String mode) {
        if (!active) return;
        boolean wasControl = isControlling();
        this.mode = "view".equals(mode) ? "view" : "control";
        if (isControlling()) {
            cursor.setVisibility(View.VISIBLE);
            cursor.setPos(x, y);
            capture();
        } else {
            if (wasControl) releaseAll();
            cursor.setVisibility(View.GONE);
            releaseCapture();
        }
    }

    /** Local end (control_state ended, socket gone): nothing more is sent. */
    public void stop() {
        handler.removeCallbacks(topEdgeTask);
        atTop = false;
        active = false;
        mode = "";
        token = "";
        pending.clear();
        lastPendingIsMove = false;
        handler.removeCallbacks(flushTask);
        flushScheduled = false;
        buttons = 0;
        cursor.setVisibility(View.GONE);
        releaseCapture();
    }

    /** Window focus came back: take the mouse again. Focus lost: lift everything held. */
    public void onWindowFocus(boolean hasFocus) {
        if (!isControlling()) return;
        if (hasFocus) capture();
        else releaseAll();
    }

    public void capture() {
        if (!isControlling()) return;
        cursor.requestFocus();
        if (!cursor.hasPointerCapture()) cursor.requestPointerCapture();
    }

    private void releaseCapture() {
        if (cursor.hasPointerCapture()) cursor.releasePointerCapture();
    }

    /** Lift every pressed key and button on the computer. */
    public void releaseAll() {
        if (!isControlling()) return;
        buttons = 0;
        add(InputMapper.releaseAll(), false);
        flush();
    }

    // ---- keyboard ----

    /** A keyboard event while controlling. Returns true when it was consumed. */
    public boolean onKey(KeyEvent e) {
        if (!isControlling()) return false;
        // The mouse's side buttons also arrive as KEYCODE_BACK / KEYCODE_FORWARD keys: the button path covers them.
        if ((e.getSource() & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE) return true;
        int action = e.getAction();
        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) return true;
        String code = InputMapper.domCode(e.getKeyCode());
        if (code == null) return true;
        add(InputMapper.key(code, action == KeyEvent.ACTION_DOWN, InputMapper.mods(e.getMetaState())), false);
        flushSoon();
        return true;
    }

    // ---- mouse ----

    private void onCapturedPointer(MotionEvent e) {
        if (!isControlling()) return;
        int action = e.getActionMasked();
        boolean toolbar = local != null && local.toolbarOpen();
        if (action == MotionEvent.ACTION_SCROLL) {
            if (toolbar) return;
            int dy = InputMapper.wheelPixels(e.getAxisValue(MotionEvent.AXIS_VSCROLL), WHEEL_PIXELS_PER_UNIT);
            int dx = InputMapper.wheelPixels(-e.getAxisValue(MotionEvent.AXIS_HSCROLL), WHEEL_PIXELS_PER_UNIT);
            if (dx != 0 || dy != 0) {
                add(InputMapper.wheel(dx, dy), false);
                flushSoon();
            }
            return;
        }
        float dx = 0f;
        float dy = 0f;
        for (int h = 0; h < e.getHistorySize(); h++) {
            dx += e.getHistoricalX(h);
            dy += e.getHistoricalY(h);
        }
        dx += e.getX();
        dy += e.getY();
        if (dx != 0f || dy != 0f) {
            // Mouse counts are screen pixels of the TV's UI, not of the (possibly 4K) stream.
            int vw = cursor.getWidth() > 0 ? cursor.getWidth() : streamW;
            int vh = cursor.getHeight() > 0 ? cursor.getHeight() : streamH;
            x = InputMapper.clamp01(x + dx / vw);
            y = InputMapper.clamp01(y + dy / vh);
            cursor.setPos(x, y);
            if (!toolbar) add(InputMapper.move(x, y), true);
            boolean top = y <= 0.001 && dy <= 0f;
            if (top && !atTop) handler.postDelayed(topEdgeTask, TOP_EDGE_MS);
            if (!top && y > 0.01) {
                handler.removeCallbacks(topEdgeTask);
                atTop = false;
            } else if (top) {
                atTop = true;
            }
        }
        int now = e.getButtonState();
        if (toolbar) {
            // Mouse on the toolbar: hover, and a left-button press clicks. The computer sees nothing.
            boolean leftDown = (now & ~buttons & MotionEvent.BUTTON_PRIMARY) != 0;
            buttons = now;
            local.onToolbarPointer(cursor.screenX(), cursor.screenY(), leftDown);
            return;
        }
        int changed = now ^ buttons;
        if (changed != 0) {
            for (int bit = 1; bit <= InputMapper.BUTTON_FORWARD; bit <<= 1) {
                if ((changed & bit) == 0) continue;
                String name = InputMapper.buttonName(bit);
                if (name == null) continue;
                boolean down = (now & bit) != 0;
                int c = 0;
                if (down) {
                    long t = SystemClock.uptimeMillis();
                    clicks = (bit == lastDownButton && t - lastDownAt < DOUBLE_CLICK_MS) ? Math.min(3, clicks + 1) : 1;
                    lastDownButton = bit;
                    lastDownAt = t;
                    c = clicks;
                }
                add(InputMapper.button(name, down, x, y, c), false);
            }
            buttons = now;
        }
        flushSoon();
    }

    // ---- batching ----

    /** Consecutive moves collapse into the newest one; anything else keeps its place. */
    private void add(String ev, boolean isMove) {
        if (isMove && lastPendingIsMove && !pending.isEmpty()) {
            pending.set(pending.size() - 1, ev);
        } else {
            pending.add(ev);
        }
        lastPendingIsMove = isMove;
        if (pending.size() >= 32) flush();
    }

    private void flushSoon() {
        if (flushScheduled) return;
        flushScheduled = true;
        handler.postDelayed(flushTask, FLUSH_MS);
    }

    private void flush() {
        handler.removeCallbacks(flushTask);
        flushScheduled = false;
        if (pending.isEmpty() || !active || token.isEmpty()) {
            pending.clear();
            lastPendingIsMove = false;
            return;
        }
        String json = InputMapper.batch(token, ++seq, pending);
        pending.clear();
        lastPendingIsMove = false;
        sender.sendControlJson(json);
    }

    /**
     * Our own arrow, drawn where the computer's pointer is (the stream itself is captured without a cursor).
     * macOS-like: white arrow, thin dark edge, soft drop shadow; sized like the macOS default pointer.
     */
    private static final class CursorView extends View {
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint edge = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint shadow = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path arrow = new Path();
        private final float shadowDy;
        private double nx = 0.5;
        private double ny = 0.5;

        CursorView(Context ctx) {
            super(ctx);
            // Arrow grid is ~14×22.5; at 1080p this gives ~26 px, about the macOS default pointer.
            float s = TvTheme.px(ctx, 100f) / 87f;
            fill.setColor(Color.WHITE);
            fill.setStyle(Paint.Style.FILL);
            edge.setColor(0xFF111114);
            edge.setStyle(Paint.Style.STROKE);
            edge.setStrokeWidth(Math.max(1.2f, 0.9f * s));
            edge.setStrokeJoin(Paint.Join.ROUND);
            shadow.setColor(0x40000000);
            shadow.setStyle(Paint.Style.FILL_AND_STROKE);
            shadow.setStrokeWidth(1.6f * s);
            shadow.setStrokeJoin(Paint.Join.ROUND);
            shadowDy = 0.9f * s;
            arrow.moveTo(0, 0);
            arrow.lineTo(0, 19 * s);
            arrow.lineTo(4.6f * s, 14.8f * s);
            arrow.lineTo(8 * s, 22.5f * s);
            arrow.lineTo(11.4f * s, 21 * s);
            arrow.lineTo(8.1f * s, 13.5f * s);
            arrow.lineTo(14 * s, 13.5f * s);
            arrow.close();
            setWillNotDraw(false);
        }

        private android.graphics.Rect video;

        void setVideoRect(android.graphics.Rect r) {
            video = r == null ? null : new android.graphics.Rect(r);
            invalidate();
        }

        float screenX() {
            return video != null ? (float) (video.left + nx * video.width()) : (float) (nx * getWidth());
        }

        float screenY() {
            return video != null ? (float) (video.top + ny * video.height()) : (float) (ny * getHeight());
        }

        void setPos(double x, double y) {
            nx = x;
            ny = y;
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float px = screenX();
            float py = screenY();
            canvas.save();
            canvas.translate(px, py + shadowDy);
            canvas.drawPath(arrow, shadow);
            canvas.translate(0, -shadowDy);
            canvas.drawPath(arrow, fill);
            canvas.drawPath(arrow, edge);
            canvas.restore();
        }
    }
}
