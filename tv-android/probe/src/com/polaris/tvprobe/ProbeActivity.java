package com.polaris.tvprobe;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.widget.TextView;

import java.util.ArrayDeque;

/**
 * Development-only input probe (control mode C0). Shows and logs (tag PolarisProbe) every key and pointer event the
 * app receives, so we can see which mouse/keyboard events reach a third-party app on this TV, whether right click or
 * ESC turn into BACK, and whether pointer capture works. Keyboard C toggles pointer capture; HOME leaves.
 */
public class ProbeActivity extends Activity {
    private static final String TAG = "PolarisProbe";
    private static final int MAX_LINES = 34;

    private TextView view;
    private final ArrayDeque<String> lines = new ArrayDeque<>();
    private long lastMoveLog = 0;
    private int moveCount = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        view = new TextView(this);
        view.setTextColor(Color.WHITE);
        view.setBackgroundColor(Color.BLACK);
        view.setTextSize(13);
        view.setTypeface(android.graphics.Typeface.MONOSPACE);
        view.setGravity(Gravity.TOP | Gravity.START);
        view.setPadding(32, 24, 32, 24);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        view.setOnCapturedPointerListener((v, e) -> {
            log("CAPTURED " + motion(e));
            return true;
        });
        setContentView(view);
        view.requestFocus();
        log("Polaris input probe. Keyboard C = toggle pointer capture. HOME = leave.");
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice d = InputDevice.getDevice(id);
            if (d == null) continue;
            log("DEVICE id=" + id + " name=" + d.getName() + " sources=0x" + Integer.toHexString(d.getSources())
                    + " kbd=" + d.getKeyboardType() + " external=" + isExternal(d));
        }
    }

    private static String isExternal(InputDevice d) {
        try {
            return String.valueOf((Boolean) InputDevice.class.getMethod("isExternal").invoke(d));
        } catch (Exception e) {
            return "?";
        }
    }

    private void log(String s) {
        Log.i(TAG, s);
        lines.addLast(s);
        while (lines.size() > MAX_LINES) lines.removeFirst();
        StringBuilder sb = new StringBuilder();
        for (String l : lines) sb.append(l).append('\n');
        view.setText(sb.toString());
    }

    private static String src(int s) {
        StringBuilder b = new StringBuilder();
        if ((s & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE) b.append("MOUSE|");
        if ((s & InputDevice.SOURCE_MOUSE_RELATIVE) == InputDevice.SOURCE_MOUSE_RELATIVE) b.append("MOUSE_REL|");
        if ((s & InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD) b.append("KEYBOARD|");
        if ((s & InputDevice.SOURCE_DPAD) == InputDevice.SOURCE_DPAD) b.append("DPAD|");
        if ((s & InputDevice.SOURCE_TOUCHSCREEN) == InputDevice.SOURCE_TOUCHSCREEN) b.append("TOUCH|");
        if ((s & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD) b.append("GAMEPAD|");
        return b.length() == 0 ? "0x" + Integer.toHexString(s) : b.substring(0, b.length() - 1);
    }

    private static String motion(MotionEvent e) {
        return MotionEvent.actionToString(e.getActionMasked())
                + " src=" + src(e.getSource())
                + " x=" + Math.round(e.getX()) + " y=" + Math.round(e.getY())
                + " rel=" + fmt(e.getAxisValue(MotionEvent.AXIS_RELATIVE_X)) + "," + fmt(e.getAxisValue(MotionEvent.AXIS_RELATIVE_Y))
                + " btn=0x" + Integer.toHexString(e.getButtonState())
                + " actBtn=0x" + Integer.toHexString(e.getActionButton())
                + " v=" + fmt(e.getAxisValue(MotionEvent.AXIS_VSCROLL)) + " h=" + fmt(e.getAxisValue(MotionEvent.AXIS_HSCROLL))
                + " dev=" + e.getDeviceId();
    }

    private static String fmt(float f) {
        return f == 0f ? "0" : String.format(java.util.Locale.ROOT, "%.2f", f);
    }

    /** Hover and capture-less moves arrive many times a second: log one in ten, always log the rest. */
    private void logMotion(String where, MotionEvent e) {
        int a = e.getActionMasked();
        if (a == MotionEvent.ACTION_HOVER_MOVE || a == MotionEvent.ACTION_MOVE) {
            moveCount++;
            long now = System.currentTimeMillis();
            if (now - lastMoveLog < 250) return;
            lastMoveLog = now;
            log(where + " (" + moveCount + " moves) " + motion(e));
            return;
        }
        log(where + " " + motion(e));
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent e) {
        logMotion("GENERIC", e);
        return true;
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent e) {
        logMotion("TOUCH", e);
        return true;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        log("KEY " + (e.getAction() == KeyEvent.ACTION_DOWN ? "down" : e.getAction() == KeyEvent.ACTION_UP ? "up" : "multi")
                + " " + KeyEvent.keyCodeToString(e.getKeyCode())
                + " scan=" + e.getScanCode()
                + " src=" + src(e.getSource())
                + " meta=0x" + Integer.toHexString(e.getMetaState())
                + " repeat=" + e.getRepeatCount()
                + " long=" + e.isLongPress()
                + " flags=0x" + Integer.toHexString(e.getFlags())
                + " dev=" + e.getDeviceId());
        if (e.getAction() == KeyEvent.ACTION_UP && e.getKeyCode() == KeyEvent.KEYCODE_C
                && (e.getSource() & InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD) {
            if (view.hasPointerCapture()) view.releasePointerCapture();
            else view.requestPointerCapture();
            log("pointer capture requested=" + !view.hasPointerCapture());
        }
        return true;
    }

    @Override
    public void onPointerCaptureChanged(boolean hasCapture) {
        log("POINTER CAPTURE " + (hasCapture ? "ON" : "OFF"));
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        log("WINDOW FOCUS " + hasFocus);
    }

    @Override
    protected void onStop() {
        log("onStop");
        super.onStop();
    }
}
