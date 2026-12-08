package com.polaris.tv;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * The toolbar while this TV controls a computer (networking.md D4b): a glass bar at the top with status, 画面与键位,
 * 显示器, 快捷键, 锁屏 and 断开, plus one panel at a time under it.
 *
 * The mouse stays captured by ControlInput while the bar is open, so nothing here takes Android focus: the cursor's
 * position is hit-tested against the items (hover = "activated"), and arrow keys / Enter / Esc move the same
 * highlight. Main thread only.
 */
public final class RemoteToolbar extends FrameLayout {
    public interface Actions {
        /** quality: auto | 4k | 1080p or null; fps 0 = unchanged; display -1 = unchanged; swap null = unchanged. */
        void onConfigure(String quality, int fps, int display, Boolean swapCtrlCmd);

        void onHotkey(String name);

        void onLock();

        void onDisconnect();

        void onFillChanged(boolean fill);
    }

    private static final int PANEL_NONE = 0;
    private static final int PANEL_PICTURE = 1;
    private static final int PANEL_DISPLAY = 2;
    private static final int PANEL_KEYS = 3;

    private static final String[][] HOTKEYS = {
            {"app-switcher", "切换应用", "⌘ Tab"},
            {"mission-control", "调度中心", "⌃ ↑"},
            {"spotlight", "聚焦搜索", "⌘ Space"},
            {"input-source", "切换输入法", "⌃ Space"},
            {"screenshot", "截图", "⇧ ⌘ 4"},
            {"force-quit", "强制退出应用", "⌥ ⌘ Esc"},
    };

    private final Actions actions;
    private final LinearLayout bar;
    private final TextView status;
    private final LinearLayout panel;
    private final List<View> barItems = new ArrayList<>();
    private final List<View> targets = new ArrayList<>();
    private final Rect hit = new Rect();
    private final int[] loc = new int[2];
    private int active = -1;
    private int openPanel = PANEL_NONE;
    private boolean open = false;

    // What the computer told us (tv_remote:info) plus local state.
    private String host = "";
    private int rttMs = -1;
    private int width = 0;
    private int height = 0;
    private int fps = 60;
    private int bitrateKbps = 0;
    private String quality = "auto";
    private int displayIndex = 0;
    private int displayCount = 1;
    private String displayName = "";
    private boolean swapCtrlCmd = true;
    private boolean fill = false;

    public RemoteToolbar(Context ctx, Actions actions) {
        super(ctx);
        this.actions = actions;
        setVisibility(GONE);
        setClipChildren(false);

        bar = new LinearLayout(ctx);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackground(TvTheme.rounded(TvTheme.GLASS, TvTheme.px(ctx, 32)));
        bar.setPadding(TvTheme.px(ctx, 28), TvTheme.px(ctx, 14), TvTheme.px(ctx, 16), TvTheme.px(ctx, 14));
        if (android.os.Build.VERSION.SDK_INT >= 21) bar.setElevation(TvTheme.px(ctx, 10));
        TvTheme.noClip(bar);

        status = TvTheme.text(ctx, 24, TvTheme.TEXT_2, false);
        status.setSingleLine(true);
        int dotPx = TvTheme.px(ctx, 12);
        status.setCompoundDrawablesWithIntrinsicBounds(TvTheme.dot(TvTheme.GREEN, dotPx), null, null, null);
        status.setCompoundDrawablePadding(TvTheme.px(ctx, 14));
        bar.addView(status, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout mid = new LinearLayout(ctx);
        mid.setOrientation(LinearLayout.HORIZONTAL);
        TvTheme.noClip(mid);
        mid.addView(barButton(ctx, "画面与键位", () -> togglePanel(PANEL_PICTURE)), barLp(ctx));
        mid.addView(barButton(ctx, "显示器", () -> togglePanel(PANEL_DISPLAY)), barLp(ctx));
        mid.addView(barButton(ctx, "快捷键", () -> togglePanel(PANEL_KEYS)), barLp(ctx));
        mid.addView(barButton(ctx, "锁屏", () -> {
            actions.onLock();
            close();
        }), barLp(ctx));
        bar.addView(mid);

        LinearLayout end = new LinearLayout(ctx);
        end.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        TextView disconnect = item(ctx, "断开", 24, true, false);
        disconnect.setTextColor(new ColorStateList(
                new int[][]{{android.R.attr.state_activated}, {}},
                new int[]{TvTheme.INK, TvTheme.RED}));
        disconnect.setTag(new Runnable() {
            @Override
            public void run() {
                close();
                actions.onDisconnect();
            }
        });
        end.addView(disconnect);
        barItems.add(disconnect);
        bar.addView(end, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        LayoutParams barLp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.TOP);
        barLp.setMargins(TvTheme.px(ctx, 134), TvTheme.px(ctx, 40), TvTheme.px(ctx, 134), 0);
        addView(bar, barLp);

        panel = new LinearLayout(ctx);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackground(TvTheme.rounded(TvTheme.GLASS, TvTheme.px(ctx, 28)));
        panel.setPadding(TvTheme.px(ctx, 32), TvTheme.px(ctx, 18), TvTheme.px(ctx, 32), TvTheme.px(ctx, 18));
        if (android.os.Build.VERSION.SDK_INT >= 21) panel.setElevation(TvTheme.px(ctx, 10));
        panel.setVisibility(GONE);
        LayoutParams panelLp = new LayoutParams(TvTheme.px(ctx, 620), LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        panelLp.topMargin = TvTheme.px(ctx, 140);
        addView(panel, panelLp);

        refreshStatus();
        rebuildTargets();
    }

    // ---- building blocks ----

    private static LinearLayout.LayoutParams barLp(Context ctx) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(TvTheme.px(ctx, 8), 0, TvTheme.px(ctx, 8), 0);
        return lp;
    }

    private TextView barButton(Context ctx, String label, Runnable onClick) {
        TextView t = item(ctx, label, 24, true, false);
        t.setTag(onClick);
        barItems.add(t);
        return t;
    }

    /** A hoverable item: white when activated (hover / keyboard), a light wash when selected (current choice). */
    private static TextView item(Context ctx, String label, float size, boolean medium, boolean selected) {
        TextView t = TvTheme.text(ctx, size, TvTheme.TEXT, medium);
        t.setText(label);
        t.setGravity(Gravity.CENTER);
        t.setSingleLine(true);
        t.setPadding(TvTheme.px(ctx, 24), TvTheme.px(ctx, 12), TvTheme.px(ctx, 24), TvTheme.px(ctx, 12));
        float r = TvTheme.px(ctx, 18);
        StateListDrawable bg = new StateListDrawable();
        bg.addState(new int[]{android.R.attr.state_activated}, TvTheme.rounded(TvTheme.CARD_FOCUS, r));
        bg.addState(new int[]{android.R.attr.state_selected}, TvTheme.rounded(0x33FFFFFF, r));
        bg.addState(new int[]{}, transparent(r));
        t.setBackground(bg);
        t.setTextColor(new ColorStateList(
                new int[][]{{android.R.attr.state_activated}, {}},
                new int[]{TvTheme.INK, TvTheme.TEXT}));
        t.setSelected(selected);
        return t;
    }

    private static Drawable transparent(float r) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(0x00000000);
        g.setCornerRadius(r);
        return g;
    }

    private LinearLayout row(String label) {
        Context ctx = getContext();
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, TvTheme.px(ctx, 10), 0, TvTheme.px(ctx, 10));
        TextView l = TvTheme.text(ctx, 24, TvTheme.TEXT_2, false);
        l.setText(label);
        row.addView(l, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    private TextView chip(LinearLayout row, String label, boolean selected, Runnable onClick) {
        TextView c = item(getContext(), label, 22, false, selected);
        c.setTag(onClick);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.leftMargin = TvTheme.px(getContext(), 8);
        row.addView(c, lp);
        return c;
    }

    // ---- panels ----

    private void togglePanel(int which) {
        openPanel = openPanel == which ? PANEL_NONE : which;
        rebuildPanel();
    }

    private void rebuildPanel() {
        panel.removeAllViews();
        Context ctx = getContext();
        if (openPanel == PANEL_NONE) {
            panel.setVisibility(GONE);
            rebuildTargets();
            return;
        }
        if (openPanel == PANEL_PICTURE) {
            LinearLayout q = row("清晰度");
            chip(q, "自动", "auto".equals(quality), () -> setQuality("auto"));
            chip(q, "4K", "4k".equals(quality), () -> setQuality("4k"));
            chip(q, "1080p", "1080p".equals(quality), () -> setQuality("1080p"));
            panel.addView(q);
            LinearLayout f = row("帧率");
            chip(f, "60", fps >= 60, () -> setFps(60));
            chip(f, "30", fps > 0 && fps < 60, () -> setFps(30));
            panel.addView(f);
            LinearLayout v = row("画面");
            chip(v, "等比", !fill, () -> setFill(false));
            chip(v, "铺满", fill, () -> setFill(true));
            panel.addView(v);
            LinearLayout k = row("Ctrl 当作 ⌘");
            chip(k, "开", swapCtrlCmd, () -> setSwap(true));
            chip(k, "关", !swapCtrlCmd, () -> setSwap(false));
            panel.addView(k);
            TextView cap = TvTheme.text(ctx, 20, TvTheme.TEXT_3, false);
            cap.setText(streamLine());
            cap.setPadding(0, TvTheme.px(ctx, 10), 0, 0);
            panel.addView(cap);
        } else if (openPanel == PANEL_DISPLAY) {
            if (displayCount <= 1) {
                TextView only = TvTheme.text(ctx, 24, TvTheme.TEXT_2, false);
                only.setText("这台电脑只有 1 台显示器" + (displayName.isEmpty() ? "" : "（" + displayName + "）"));
                only.setPadding(0, TvTheme.px(ctx, 10), 0, TvTheme.px(ctx, 10));
                panel.addView(only);
            } else {
                for (int i = 0; i < displayCount; i++) {
                    final int index = i;
                    String label = "显示器 " + (i + 1) + (i == 0 ? "（主显示器）" : "");
                    LinearLayout r = row(i == displayIndex && !displayName.isEmpty() ? label + " · " + displayName : label);
                    chip(r, i == displayIndex ? "当前" : "切换", i == displayIndex, () -> {
                        if (index != displayIndex) actions.onConfigure(null, 0, index, null);
                    });
                    panel.addView(r);
                }
            }
        } else if (openPanel == PANEL_KEYS) {
            for (String[] h : HOTKEYS) {
                final String name = h[0];
                LinearLayout r = row(h[1]);
                chip(r, h[2], false, () -> {
                    actions.onHotkey(name);
                    close();
                });
                panel.addView(r);
            }
            TextView cap = TvTheme.text(ctx, 20, TvTheme.TEXT_3, false);
            cap.setText("电视系统会拦下这些组合键，从这里点就会发到电脑");
            cap.setPadding(0, TvTheme.px(ctx, 10), 0, 0);
            panel.addView(cap);
        }
        if (panel.getVisibility() != VISIBLE) TvTheme.fadeIn(panel);
        rebuildTargets();
    }

    private void setQuality(String q) {
        if (q.equals(quality)) return;
        quality = q;
        actions.onConfigure(q, 0, -1, null);
        rebuildPanel();
    }

    private void setFps(int f) {
        if (f == fps) return;
        fps = f;
        actions.onConfigure(null, f, -1, null);
        rebuildPanel();
    }

    private void setFill(boolean f) {
        if (f == fill) return;
        fill = f;
        actions.onFillChanged(f);
        rebuildPanel();
    }

    private void setSwap(boolean s) {
        if (s == swapCtrlCmd) return;
        swapCtrlCmd = s;
        actions.onConfigure(null, 0, -1, s);
        rebuildPanel();
    }

    private String streamLine() {
        if (height <= 0) return "";
        String mbps = bitrateKbps > 0 ? String.format(java.util.Locale.ROOT, " · %.0f Mbps", bitrateKbps / 1000.0) : "";
        return "HEVC" + mbps + " · " + width + "×" + height + " · " + fps + " fps";
    }

    // ---- state from the session ----

    public void reset(String hostName) {
        host = hostName == null ? "" : hostName;
        rttMs = -1;
        width = 0;
        height = 0;
        fps = 60;
        bitrateKbps = 0;
        quality = "auto";
        displayIndex = 0;
        displayCount = 1;
        displayName = "";
        swapCtrlCmd = true;
        close();
        refreshStatus();
    }

    public void setInfo(int width, int height, int fps, int bitrateKbps, String quality, int displayIndex, int displayCount,
                        String displayName, boolean swapCtrlCmd) {
        this.width = width;
        this.height = height;
        this.fps = fps > 0 ? fps : this.fps;
        this.bitrateKbps = bitrateKbps;
        if (quality != null && !quality.isEmpty()) this.quality = quality;
        this.displayIndex = displayIndex;
        this.displayCount = Math.max(1, displayCount);
        this.displayName = displayName == null ? "" : displayName;
        this.swapCtrlCmd = swapCtrlCmd;
        refreshStatus();
        if (open && openPanel != PANEL_NONE) rebuildPanel();
    }

    public void setRtt(int ms) {
        rttMs = ms;
        refreshStatus();
    }

    public boolean isFill() {
        return fill;
    }

    private void refreshStatus() {
        StringBuilder sb = new StringBuilder(host.isEmpty() ? "电脑" : host);
        if (rttMs >= 0) sb.append(" · ").append(rttMs).append(" ms");
        if (height > 0) sb.append(" · ").append(height >= 2160 ? "4K" : height + "p").append(' ').append(fps);
        status.setText(sb.toString());
    }

    // ---- open / close ----

    public boolean isOpen() {
        return open;
    }

    public void openBar() {
        if (open) return;
        open = true;
        openPanel = PANEL_NONE;
        panel.setVisibility(GONE);
        rebuildTargets();
        setActive(-1);
        TvTheme.fadeIn(this);
    }

    public void close() {
        if (!open) {
            setVisibility(GONE);
            return;
        }
        open = false;
        openPanel = PANEL_NONE;
        panel.setVisibility(GONE);
        setActive(-1);
        TvTheme.fadeOut(this);
    }

    public void toggle() {
        if (open) close();
        else openBar();
    }

    private void rebuildTargets() {
        targets.clear();
        targets.addAll(barItems);
        if (openPanel != PANEL_NONE) collect(panel, targets);
        if (active >= targets.size()) active = -1;
        for (int i = 0; i < targets.size(); i++) targets.get(i).setActivated(i == active);
    }

    private static void collect(View v, List<View> out) {
        if (v.getTag() instanceof Runnable) out.add(v);
        if (v instanceof android.view.ViewGroup) {
            android.view.ViewGroup g = (android.view.ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) collect(g.getChildAt(i), out);
        }
    }

    private void setActive(int i) {
        active = i;
        for (int j = 0; j < targets.size(); j++) targets.get(j).setActivated(j == i);
    }

    // ---- mouse (cursor position in screen pixels) ----

    private int indexAt(float x, float y) {
        for (int i = 0; i < targets.size(); i++) {
            View t = targets.get(i);
            if (t.getVisibility() != VISIBLE || !t.isShown()) continue;
            t.getLocationOnScreen(loc);
            hit.set(loc[0], loc[1], loc[0] + t.getWidth(), loc[1] + t.getHeight());
            if (hit.contains(Math.round(x), Math.round(y))) return i;
        }
        return -1;
    }

    private boolean inside(View v, float x, float y) {
        if (v.getVisibility() != VISIBLE) return false;
        v.getLocationOnScreen(loc);
        hit.set(loc[0], loc[1], loc[0] + v.getWidth(), loc[1] + v.getHeight());
        return hit.contains(Math.round(x), Math.round(y));
    }

    public void onPointerMove(float x, float y) {
        if (!open) return;
        int i = indexAt(x, y);
        if (i != active) setActive(i);
    }

    /** A click while open: an item runs; outside the bar and panel closes the toolbar. */
    public void onPointerClick(float x, float y) {
        if (!open) return;
        int i = indexAt(x, y);
        if (i >= 0) {
            run(targets.get(i));
            return;
        }
        if (!inside(bar, x, y) && !inside(panel, x, y)) close();
    }

    private static void run(View v) {
        Object tag = v.getTag();
        if (tag instanceof Runnable) ((Runnable) tag).run();
    }

    // ---- keyboard ----

    /** Keys while open: arrows move, Enter / Space run, Esc closes the panel and then the bar. Swallows the rest. */
    public boolean onKey(KeyEvent e) {
        if (!open) return false;
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        int n = targets.size();
        switch (e.getKeyCode()) {
            case KeyEvent.KEYCODE_DPAD_LEFT:
            case KeyEvent.KEYCODE_DPAD_UP:
                if (n > 0) setActive(active <= 0 ? n - 1 : active - 1);
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
            case KeyEvent.KEYCODE_DPAD_DOWN:
            case KeyEvent.KEYCODE_TAB:
                if (n > 0) setActive(active < 0 || active >= n - 1 ? 0 : active + 1);
                return true;
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_SPACE:
                if (active >= 0 && active < n) run(targets.get(active));
                return true;
            case KeyEvent.KEYCODE_ESCAPE:
            case KeyEvent.KEYCODE_BACK:
                if (openPanel != PANEL_NONE) {
                    openPanel = PANEL_NONE;
                    rebuildPanel();
                } else {
                    close();
                }
                return true;
            default:
                return true;
        }
    }
}
