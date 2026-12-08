package com.polaris.tv;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * TV control mode (D4b): turns Android key codes, meta state and mouse buttons into the compact events of
 * shared/receiverControl.mjs. No android.* imports (the constants are Android's documented values), so the JVM vector
 * check can run it against tests/fixtures/receiver-control-vectors.json.
 */
public final class InputMapper {
    private InputMapper() {}

    // android.view.KeyEvent meta state bits
    public static final int META_SHIFT_ON = 0x1;
    public static final int META_ALT_ON = 0x2;
    public static final int META_CTRL_ON = 0x1000;
    public static final int META_META_ON = 0x10000;

    // android.view.MotionEvent button bits
    public static final int BUTTON_PRIMARY = 1;
    public static final int BUTTON_SECONDARY = 2;
    public static final int BUTTON_TERTIARY = 4;
    public static final int BUTTON_BACK = 8;
    public static final int BUTTON_FORWARD = 16;

    private static final Map<Integer, String> KEYS = new HashMap<>();

    static {
        for (int i = 0; i < 26; i++) KEYS.put(29 + i, "Key" + (char) ('A' + i)); // KEYCODE_A..Z
        for (int i = 0; i < 10; i++) KEYS.put(7 + i, "Digit" + i); // KEYCODE_0..9
        for (int i = 0; i < 12; i++) KEYS.put(131 + i, "F" + (i + 1)); // KEYCODE_F1..F12
        for (int i = 0; i < 10; i++) KEYS.put(144 + i, "Numpad" + i); // KEYCODE_NUMPAD_0..9
        Object[][] rest = {
            {66, "Enter"}, {111, "Escape"}, {67, "Backspace"}, {112, "Delete"}, {61, "Tab"}, {62, "Space"},
            {59, "ShiftLeft"}, {60, "ShiftRight"}, {113, "ControlLeft"}, {114, "ControlRight"},
            {57, "AltLeft"}, {58, "AltRight"}, {117, "MetaLeft"}, {118, "MetaRight"}, {115, "CapsLock"},
            {19, "ArrowUp"}, {20, "ArrowDown"}, {21, "ArrowLeft"}, {22, "ArrowRight"},
            {122, "Home"}, {123, "End"}, {92, "PageUp"}, {93, "PageDown"}, {124, "Insert"},
            {68, "Backquote"}, {69, "Minus"}, {70, "Equal"}, {71, "BracketLeft"}, {72, "BracketRight"},
            {73, "Backslash"}, {74, "Semicolon"}, {75, "Quote"}, {76, "Slash"}, {55, "Comma"}, {56, "Period"},
            {154, "NumpadDivide"}, {155, "NumpadMultiply"}, {156, "NumpadSubtract"}, {157, "NumpadAdd"},
            {158, "NumpadDecimal"}, {160, "NumpadEnter"}, {161, "NumpadEqual"}, {143, "NumLock"},
        };
        for (Object[] r : rest) KEYS.put((Integer) r[0], (String) r[1]);
    }

    /** DOM code for an Android key code from a physical keyboard, or null when it is not one we forward. */
    public static String domCode(int keyCode) {
        return KEYS.get(keyCode);
    }

    public static List<String> mods(int metaState) {
        List<String> out = new ArrayList<>();
        if ((metaState & META_SHIFT_ON) != 0) out.add("shift");
        if ((metaState & META_CTRL_ON) != 0) out.add("ctrl");
        if ((metaState & META_ALT_ON) != 0) out.add("alt");
        if ((metaState & META_META_ON) != 0) out.add("meta");
        return out;
    }

    /** Button name for one MotionEvent button bit; null for anything else. */
    public static String buttonName(int button) {
        switch (button) {
            case BUTTON_PRIMARY: return "left";
            case BUTTON_SECONDARY: return "right";
            case BUTTON_TERTIARY: return "middle";
            case BUTTON_BACK: return "back";
            case BUTTON_FORWARD: return "forward";
            default: return null;
        }
    }

    public static double clamp01(double v) {
        if (Double.isNaN(v)) return 0.5;
        return v < 0 ? 0 : (v > 1 ? 1 : v);
    }

    private static String num(double v) {
        double r = Math.round(clamp01(v) * 10000.0) / 10000.0;
        if (r == Math.rint(r)) return String.valueOf((long) r);
        String s = String.format(Locale.ROOT, "%.4f", r);
        while (s.endsWith("0")) s = s.substring(0, s.length() - 1);
        return s;
    }

    public static String move(double x, double y) {
        return "{\"t\":\"m\",\"x\":" + num(x) + ",\"y\":" + num(y) + "}";
    }

    public static String button(String b, boolean down, double x, double y, int clicks) {
        return "{\"t\":\"b\",\"b\":\"" + b + "\",\"d\":" + (down ? 1 : 0) + ",\"x\":" + num(x) + ",\"y\":" + num(y)
                + (down && clicks >= 1 && clicks <= 3 ? ",\"c\":" + clicks : "") + "}";
    }

    public static String wheel(int dx, int dy) {
        return "{\"t\":\"w\",\"dx\":" + dx + ",\"dy\":" + dy + "}";
    }

    public static String key(String code, boolean down, List<String> mods) {
        StringBuilder sb = new StringBuilder("{\"t\":\"k\",\"code\":\"").append(code).append("\",\"d\":").append(down ? 1 : 0)
                .append(",\"mods\":[");
        for (int i = 0; i < mods.size(); i++) sb.append(i == 0 ? "" : ",").append('"').append(mods.get(i)).append('"');
        return sb.append("]}").toString();
    }

    public static String releaseAll() {
        return "{\"t\":\"r\"}";
    }

    /** One tv_remote:input message (the caller seals it as a type-2 record). */
    public static String batch(String sid, long seq, List<String> events) {
        StringBuilder sb = new StringBuilder("{\"type\":\"tv_remote:input\",\"sid\":\"").append(sid)
                .append("\",\"seq\":").append(seq).append(",\"ev\":[");
        for (int i = 0; i < events.size(); i++) sb.append(i == 0 ? "" : ",").append(events.get(i));
        return sb.append("]}").toString();
    }

    /** Wheel pixels for one Android scroll unit (AXIS_VSCROLL); Android's +1 means "up", the helper's +dy too. */
    public static int wheelPixels(float axis, int pixelsPerUnit) {
        return Math.round(axis * pixelsPerUnit);
    }
}
