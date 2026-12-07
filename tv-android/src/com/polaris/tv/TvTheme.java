package com.polaris.tv;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ReplacementSpan;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.Interpolator;
import android.view.animation.LinearInterpolator;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Visual language of the TV app (tvOS-like, dark, 10-foot): one place for colors, type scale,
 * focus motion and the small set of building blocks the screens consume. Visual only — no
 * behaviour, key handling or protocol lives here.
 *
 * Sizes are given in "design px" on a 1920×1080 canvas and scaled to the real screen width, so the
 * layout looks the same on a 1080p or 4K panel regardless of the TV's reported density.
 */
public final class TvTheme {
    private TvTheme() {}

    // ---- palette ----
    public static final int TEXT = 0xFFF5F5F7;
    public static final int TEXT_2 = 0x99F5F5F7;   // secondary, ~60%
    public static final int TEXT_3 = 0x73F5F5F7;   // captions, ~45%
    public static final int INK = 0xFF111114;       // text on a focused (white) card
    public static final int INK_2 = 0x99111114;
    public static final int CARD = 0x14FFFFFF;      // resting card, 8% white
    public static final int CARD_FOCUS = 0xF2F5F5F7;
    public static final int GLASS = 0xC2262A33;     // translucent dark panel (no live blur below API 31)
    public static final int SCRIM = 0x8C000000;
    public static final int GREEN = 0xFF30D158;
    public static final int ORANGE = 0xFFFF9F0A;
    public static final int RED = 0xFFFF6961;

    public static final int ANIM_MS = 200;
    public static final Interpolator EASE = new DecelerateInterpolator(2f);

    /** Design px (1920-wide canvas) → real px. */
    public static int px(Context ctx, float design) {
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        int w = Math.max(dm.widthPixels, dm.heightPixels);
        return Math.round(design * w / 1920f);
    }

    /** 5% overscan-safe margins on every side. */
    public static void safeArea(View v) {
        Context c = v.getContext();
        v.setPadding(px(c, 96), px(c, 54), px(c, 96), px(c, 54));
    }

    // ---- backgrounds ----
    public static GradientDrawable backdrop() {
        GradientDrawable g = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                new int[]{0xFF1D2A44, 0xFF0E1422, 0xFF07090D});
        return g;
    }

    public static GradientDrawable rounded(int color, float radiusPx) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radiusPx);
        return g;
    }

    public static GradientDrawable pillBg() {
        return rounded(GLASS, 999f);
    }

    public static GradientDrawable dot(int color, int sizePx) {
        GradientDrawable g = new GradientDrawable();
        g.setShape(GradientDrawable.OVAL);
        g.setColor(color);
        g.setSize(sizePx, sizePx);
        return g;
    }

    // ---- type ----
    public static TextView text(Context ctx, float designSize, int color, boolean medium) {
        TextView t = new TextView(ctx);
        t.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(ctx, designSize));
        t.setTextColor(color);
        t.setTypeface(Typeface.create(medium ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        t.setIncludeFontPadding(false);
        t.setLineSpacing(0, 1.15f);
        return t;
    }

    public static TextView title(Context ctx, String s) {
        TextView t = text(ctx, 64, TEXT, true);
        t.setText(s);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    public static TextView body(Context ctx, String s) {
        TextView t = text(ctx, 34, TEXT_2, false);
        t.setText(s);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    public static TextView caption(Context ctx, String s) {
        TextView t = text(ctx, 28, TEXT_3, false);
        t.setText(s);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    /** Translucent capsule for HUDs and toasts. */
    public static TextView pill(Context ctx) {
        TextView t = text(ctx, 28, TEXT, false);
        t.setBackground(pillBg());
        t.setPadding(px(ctx, 36), px(ctx, 18), px(ctx, 36), px(ctx, 18));
        t.setGravity(Gravity.CENTER_VERTICAL);
        t.setSingleLine(false);
        t.setMaxLines(2);
        if (android.os.Build.VERSION.SDK_INT >= 21) t.setElevation(px(ctx, 8));
        return t;
    }

    // ---- motion ----
    public static void fadeIn(View v) {
        v.animate().cancel();
        if (v.getVisibility() != View.VISIBLE) {
            v.setAlpha(0f);
            v.setVisibility(View.VISIBLE);
        }
        v.animate().alpha(1f).setDuration(ANIM_MS).setInterpolator(EASE).start();
    }

    public static void fadeOut(View v) {
        v.animate().cancel();
        if (v.getVisibility() != View.VISIBLE) return;
        v.animate().alpha(0f).setDuration(ANIM_MS * 2).setInterpolator(EASE)
                .withEndAction(() -> v.setVisibility(View.GONE)).start();
    }

    /** Lets a focused child scale past its parent's bounds. */
    public static void noClip(ViewGroup g) {
        g.setClipChildren(false);
        g.setClipToPadding(false);
    }

    private static void lift(View v, boolean focused, float scale, float zDesign) {
        v.animate().cancel();
        v.animate().scaleX(focused ? scale : 1f).scaleY(focused ? scale : 1f)
                .translationZ(focused ? px(v.getContext(), zDesign) : 0f)
                .setDuration(ANIM_MS).setInterpolator(EASE).start();
    }

    // ---- focusable building blocks ----

    /** Big tvOS-style card: glyph, title, subtitle. Focus → white, scale 1.08, soft shadow. */
    public static final class FocusCard extends LinearLayout {
        private final Glyph glyph;
        private final TextView titleView;
        private final TextView subView;
        private final GradientDrawable bg;

        public FocusCard(Context ctx, int glyphKind, String title, String sub) {
            super(ctx);
            setOrientation(VERTICAL);
            setGravity(Gravity.START | Gravity.BOTTOM);
            int pad = px(ctx, 48);
            setPadding(pad, pad, pad, pad);
            bg = rounded(CARD, px(ctx, 40));
            setBackground(bg);
            setFocusable(true);
            setFocusableInTouchMode(true);
            setClickable(true);

            glyph = new Glyph(ctx, glyphKind);
            addView(glyph, new LayoutParams(px(ctx, 96), px(ctx, 96)));
            View gap = new View(ctx);
            addView(gap, new LayoutParams(1, 0, 1f));
            titleView = text(ctx, 50, TEXT, true);
            titleView.setText(title);
            addView(titleView);
            subView = text(ctx, 30, TEXT_2, false);
            subView.setText(sub);
            subView.setPadding(0, px(ctx, 12), 0, 0);
            addView(subView);
            setOnFocusChangeListener((v, f) -> apply(f));
            apply(false);
        }

        private void apply(boolean f) {
            bg.setColor(f ? CARD_FOCUS : CARD);
            titleView.setTextColor(f ? INK : TEXT);
            subView.setTextColor(f ? INK_2 : TEXT_2);
            glyph.setColor(f ? INK : TEXT);
            lift(this, f, 1.08f, 28);
        }
    }

    /** List row (computer picker). Focus → white, scale 1.04. */
    public static final class FocusRow extends LinearLayout {
        private final Glyph glyph;
        private final TextView name;
        private final TextView detail;
        private final GradientDrawable bg;

        public FocusRow(Context ctx, String label, String trailing) {
            super(ctx);
            setOrientation(HORIZONTAL);
            setGravity(Gravity.CENTER_VERTICAL);
            setPadding(px(ctx, 40), 0, px(ctx, 40), 0);
            bg = rounded(CARD, px(ctx, 28));
            setBackground(bg);
            setFocusable(true);
            setFocusableInTouchMode(true);
            setClickable(true);
            glyph = new Glyph(ctx, Glyph.LAPTOP);
            addView(glyph, new LayoutParams(px(ctx, 52), px(ctx, 52)));
            name = text(ctx, 36, TEXT, true);
            name.setText(label);
            name.setSingleLine(true);
            name.setPadding(px(ctx, 28), 0, 0, 0);
            addView(name, new LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            detail = text(ctx, 28, TEXT_3, false);
            detail.setText(trailing == null ? "" : trailing);
            addView(detail);
            setOnFocusChangeListener((v, f) -> apply(f));
            apply(false);
        }

        private void apply(boolean f) {
            bg.setColor(f ? CARD_FOCUS : CARD);
            name.setTextColor(f ? INK : TEXT);
            detail.setTextColor(f ? INK_2 : TEXT_3);
            glyph.setColor(f ? INK : TEXT);
            lift(this, f, 1.04f, 18);
        }
    }

    /** Pill-shaped dialog button. */
    public static final class FocusButton extends TextView {
        private final GradientDrawable bg;

        public FocusButton(Context ctx, String label) {
            super(ctx);
            setText(label);
            setTextSize(TypedValue.COMPLEX_UNIT_PX, px(ctx, 32));
            setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            setGravity(Gravity.CENTER);
            setPadding(px(ctx, 56), px(ctx, 22), px(ctx, 56), px(ctx, 22));
            bg = rounded(0x1FFFFFFF, px(ctx, 24));
            setBackground(bg);
            setFocusable(true);
            setFocusableInTouchMode(true);
            setClickable(true);
            setOnFocusChangeListener((v, f) -> apply(f));
            apply(false);
        }

        private void apply(boolean f) {
            bg.setColor(f ? CARD_FOCUS : 0x1FFFFFFF);
            setTextColor(f ? INK : TEXT);
            lift(this, f, 1.06f, 14);
        }
    }

    // ---- glyphs (line icons drawn with Paint; no icon fonts or resources) ----
    public static final class Glyph extends View {
        public static final int DISPLAY_PLUS = 1;
        public static final int MOUSE = 2;
        public static final int LAPTOP = 3;
        public static final int STOP = 4;
        public static final int LOCK = 5;

        private final int kind;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path path = new Path();
        private final RectF r = new RectF();

        public Glyph(Context ctx, int kind) {
            super(ctx);
            this.kind = kind;
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeJoin(Paint.Join.ROUND);
            p.setColor(TEXT);
        }

        public void setColor(int c) {
            p.setColor(c);
            invalidate();
        }

        @Override
        protected void onDraw(Canvas c) {
            float s = Math.min(getWidth(), getHeight()) / 24f;  // 24-unit icon grid
            p.setStrokeWidth(1.6f * s);
            c.save();
            c.translate((getWidth() - 24 * s) / 2f, (getHeight() - 24 * s) / 2f);
            path.reset();
            switch (kind) {
                case DISPLAY_PLUS:
                    r.set(3 * s, 4 * s, 21 * s, 16 * s);
                    c.drawRoundRect(r, 2 * s, 2 * s, p);
                    c.drawLine(8 * s, 20 * s, 16 * s, 20 * s, p);
                    c.drawLine(12 * s, 16 * s, 12 * s, 20 * s, p);
                    c.drawLine(12 * s, 7.5f * s, 12 * s, 12.5f * s, p);
                    c.drawLine(9.5f * s, 10 * s, 14.5f * s, 10 * s, p);
                    break;
                case MOUSE:
                    r.set(6.5f * s, 3 * s, 17.5f * s, 21 * s);
                    c.drawRoundRect(r, 5.5f * s, 5.5f * s, p);
                    c.drawLine(12 * s, 7 * s, 12 * s, 10 * s, p);
                    break;
                case LAPTOP:
                    r.set(5 * s, 5 * s, 19 * s, 15 * s);
                    c.drawRoundRect(r, 1.5f * s, 1.5f * s, p);
                    c.drawLine(3 * s, 19 * s, 21 * s, 19 * s, p);
                    break;
                case STOP:
                    c.drawCircle(12 * s, 12 * s, 9 * s, p);
                    c.drawLine(5.6f * s, 5.6f * s, 18.4f * s, 18.4f * s, p);
                    break;
                case LOCK:
                    r.set(5 * s, 11 * s, 19 * s, 21 * s);
                    c.drawRoundRect(r, 2 * s, 2 * s, p);
                    r.set(8 * s, 4 * s, 16 * s, 14 * s);
                    c.drawArc(r, 180, 180, false, p);
                    c.drawLine(8 * s, 8 * s, 8 * s, 11 * s, p);
                    c.drawLine(16 * s, 8 * s, 16 * s, 11 * s, p);
                    break;
                default:
                    break;
            }
            c.restore();
        }
    }

    /** Thin rotating ring for "waiting" states. */
    public static final class Spinner extends View {
        private final Paint track = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint arc = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF r = new RectF();
        private final ValueAnimator spin = ValueAnimator.ofFloat(0f, 360f);

        public Spinner(Context ctx) {
            super(ctx);
            for (Paint q : new Paint[]{track, arc}) {
                q.setStyle(Paint.Style.STROKE);
                q.setStrokeCap(Paint.Cap.ROUND);
            }
            track.setColor(0x33FFFFFF);
            arc.setColor(TEXT);
            spin.setDuration(900);
            spin.setRepeatCount(ValueAnimator.INFINITE);
            spin.setInterpolator(new LinearInterpolator());
            spin.addUpdateListener(a -> setRotation((float) a.getAnimatedValue()));
        }

        @Override
        protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (getVisibility() == VISIBLE) spin.start();
        }

        @Override
        protected void onDetachedFromWindow() {
            spin.cancel();
            super.onDetachedFromWindow();
        }

        @Override
        protected void onVisibilityChanged(View changed, int visibility) {
            super.onVisibilityChanged(changed, visibility);
            if (visibility == VISIBLE && isAttachedToWindow()) {
                if (!spin.isStarted()) spin.start();
            } else {
                spin.cancel();
            }
        }

        @Override
        protected void onDraw(Canvas c) {
            float w = Math.min(getWidth(), getHeight());
            float sw = w / 14f;
            track.setStrokeWidth(sw);
            arc.setStrokeWidth(sw);
            r.set(sw, sw, w - sw, w - sw);
            c.drawOval(r, track);
            c.drawArc(r, -90, 90, false, arc);
        }
    }

    // ---- keycaps: remote keys in hint text ("按 OK 确认，按 → 忽略") drawn as small rounded caps ----
    private static final Pattern KEYS = Pattern.compile("OK|返回|[←→↑↓]");

    public static CharSequence keycaps(Context ctx, CharSequence text) {
        if (text == null) return "";
        SpannableString s = new SpannableString(text);
        Matcher m = KEYS.matcher(text);
        while (m.find()) {
            s.setSpan(new KeycapSpan(px(ctx, 10), px(ctx, 12)), m.start(), m.end(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        return s;
    }

    private static final class KeycapSpan extends ReplacementSpan {
        private final float radius;
        private final float padX;
        private final RectF r = new RectF();

        KeycapSpan(float radius, float padX) {
            this.radius = radius;
            this.padX = padX;
        }

        @Override
        public int getSize(Paint paint, CharSequence text, int start, int end, Paint.FontMetricsInt fm) {
            return Math.round(paint.measureText(text, start, end) + padX * 2 + padX);
        }

        @Override
        public void draw(Canvas c, CharSequence text, int start, int end, float x, int top, int y, int bottom, Paint paint) {
            float w = paint.measureText(text, start, end);
            Paint.FontMetrics fm = paint.getFontMetrics();
            float half = padX / 2f;
            r.set(x + half, y + fm.ascent - padX * 0.35f, x + half + w + padX * 2, y + fm.descent + padX * 0.35f);
            int old = paint.getColor();
            Paint.Style st = paint.getStyle();
            paint.setColor(0x29FFFFFF);
            paint.setStyle(Paint.Style.FILL);
            c.drawRoundRect(r, radius, radius, paint);
            paint.setStyle(st);
            paint.setColor(old);
            c.drawText(text, start, end, x + half + padX, y, paint);
        }
    }

    /**
     * Full-screen status page (searching, connecting, pairing, errors). Driven only by set(title, sub):
     * a "配对码  123 456" title becomes a large pairing code; titles that read as in-progress get a spinner.
     */
    public static final class StatusPanel extends LinearLayout {
        private static final Pattern PAIR = Pattern.compile("^配对码\\s+([0-9][0-9 ]*[0-9])\\s*(.*)$");
        private final TextView brand;
        private final Spinner spinner;
        private final TextView code;
        private final TextView titleView;
        private final TextView subView;

        public StatusPanel(Context ctx) {
            super(ctx);
            setOrientation(VERTICAL);
            setGravity(Gravity.CENTER);
            setBackground(backdrop());
            safeArea(this);

            brand = caption(ctx, "Polaris TV");
            brand.setLetterSpacing(0.04f);
            addView(brand);

            spinner = new Spinner(ctx);
            LayoutParams sl = new LayoutParams(px(ctx, 84), px(ctx, 84));
            sl.topMargin = px(ctx, 64);
            sl.bottomMargin = px(ctx, 44);
            addView(spinner, sl);

            code = text(ctx, 180, TEXT, false);
            code.setTypeface(Typeface.create("sans-serif-light", Typeface.NORMAL));
            code.setLetterSpacing(0.18f);
            code.setGravity(Gravity.CENTER);
            code.setFontFeatureSettings("tnum");
            code.setPadding(0, px(ctx, 40), 0, px(ctx, 40));
            code.setVisibility(GONE);

            titleView = text(ctx, 56, TEXT, true);
            titleView.setGravity(Gravity.CENTER);
            addView(titleView);
            addView(code);

            subView = text(ctx, 32, TEXT_2, false);
            subView.setGravity(Gravity.CENTER);
            subView.setPadding(px(ctx, 120), px(ctx, 28), px(ctx, 120), 0);
            subView.setLineSpacing(px(ctx, 10), 1f);
            addView(subView);
        }

        /** Small grey line above everything (brand / panel info). */
        public void setBrand(String s) {
            brand.setText(s == null ? "" : s);
        }

        public void set(String title, String sub) {
            String t = title == null ? "" : title;
            Matcher m = PAIR.matcher(t);
            if (m.matches()) {
                code.setText(m.group(1).replaceAll("\\s+", " "));
                code.setVisibility(VISIBLE);
                String extra = m.group(2) == null ? "" : m.group(2).trim();
                titleView.setText(extra.isEmpty() ? "配对码" : "配对码 " + extra);
                titleView.setTextColor(TEXT_2);
                titleView.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(getContext(), 34));
                spinner.setVisibility(GONE);
            } else {
                code.setVisibility(GONE);
                titleView.setText(t);
                titleView.setTextColor(TEXT);
                titleView.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(getContext(), 56));
                spinner.setVisibility(looksBusy(t, sub) ? VISIBLE : INVISIBLE);
            }
            subView.setText(keycaps(getContext(), sub == null ? "" : sub));
        }

        private static boolean looksBusy(String t, String sub) {
            if (sub != null && sub.contains("按 OK")) return false;
            return t.endsWith("...") || t.endsWith("…") || t.startsWith("正在") || t.startsWith("等待")
                    || t.startsWith("已验证") || t.startsWith("已接入") || t.startsWith("已与");
        }
    }
}
