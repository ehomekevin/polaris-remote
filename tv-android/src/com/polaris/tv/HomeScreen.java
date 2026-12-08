package com.polaris.tv;

import android.content.Context;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.List;

/**
 * The app's first screen: two separate things this TV can do, never mixed (networking.md D4b).
 *   做电脑的副屏 — the TV extends a computer's desktop (second screen).
 *   控制电脑     — the TV controls a computer's main screen with a USB mouse and keyboard (TV remote).
 * Also lists the computers to control when more than one answers (the two cards step aside for the list).
 * Look and motion come from TvTheme.
 */
public final class HomeScreen extends LinearLayout {
    public interface Listener {
        void onSecondScreen();

        void onRemote();

        void onPickComputer(int index);
    }

    private final TextView title;
    private final TextView status;
    private final LinearLayout cardsRow;
    private final LinearLayout computers;
    private final TvTheme.FocusCard secondBtn;
    private final TvTheme.FocusCard remoteBtn;
    private final Listener listener;

    public HomeScreen(Context ctx, Listener listener) {
        super(ctx);
        this.listener = listener;
        setOrientation(VERTICAL);
        setGravity(Gravity.CENTER_HORIZONTAL);
        setBackground(TvTheme.backdrop());
        TvTheme.safeArea(this);
        TvTheme.noClip(this);

        TextView brand = TvTheme.text(ctx, 30, TvTheme.TEXT_3, true);
        brand.setText("Polaris");
        brand.setLetterSpacing(0.04f);
        LayoutParams blp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        addView(brand, blp);

        addView(new View(ctx), new LayoutParams(1, 0, 1f));

        title = TvTheme.title(ctx, "这台电视要做什么？");
        addView(title, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        cardsRow = new LinearLayout(ctx);
        cardsRow.setOrientation(HORIZONTAL);
        cardsRow.setGravity(Gravity.CENTER);
        TvTheme.noClip(cardsRow);
        secondBtn = new TvTheme.FocusCard(ctx, TvTheme.Glyph.DISPLAY_PLUS, "做电脑的副屏", "把电视当作电脑的扩展屏幕");
        remoteBtn = new TvTheme.FocusCard(ctx, TvTheme.Glyph.MOUSE, "控制电脑", "接上 USB 键盘鼠标，操作电脑主屏");
        cardsRow.addView(secondBtn, cardLp(ctx));
        cardsRow.addView(remoteBtn, cardLp(ctx));
        LayoutParams rowLp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = TvTheme.px(ctx, 96);
        addView(cardsRow, rowLp);
        secondBtn.setOnClickListener(v -> listener.onSecondScreen());
        remoteBtn.setOnClickListener(v -> listener.onRemote());
        secondBtn.setId(View.generateViewId());
        remoteBtn.setId(View.generateViewId());
        secondBtn.setNextFocusRightId(remoteBtn.getId());
        remoteBtn.setNextFocusLeftId(secondBtn.getId());

        computers = new LinearLayout(ctx);
        computers.setOrientation(VERTICAL);
        computers.setGravity(Gravity.CENTER_HORIZONTAL);
        TvTheme.noClip(computers);
        computers.setVisibility(GONE);
        LayoutParams clp = new LayoutParams(TvTheme.px(ctx, 1100), LayoutParams.WRAP_CONTENT);
        clp.topMargin = TvTheme.px(ctx, 72);
        addView(computers, clp);

        addView(new View(ctx), new LayoutParams(1, 0, 1f));

        status = TvTheme.text(ctx, 32, TvTheme.TEXT_2, false);
        status.setGravity(Gravity.CENTER);
        status.setMaxLines(2);
        status.setEllipsize(TextUtils.TruncateAt.END);
        status.setPadding(TvTheme.px(ctx, 160), 0, TvTheme.px(ctx, 160), 0);
        addView(status, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    private static LayoutParams cardLp(Context ctx) {
        LayoutParams lp = new LayoutParams(TvTheme.px(ctx, 560), TvTheme.px(ctx, 440));
        int m = TvTheme.px(ctx, 32);
        lp.setMargins(m, 0, m, 0);
        return lp;
    }

    public void show(String message) {
        boolean wasHidden = getVisibility() != VISIBLE;
        showCards();
        setStatus(message);
        if (wasHidden) TvTheme.fadeIn(this);
        else setVisibility(VISIBLE);
        remoteBtn.post(() -> {
            if (!secondBtn.hasFocus() && !remoteBtn.hasFocus()) secondBtn.requestFocus();
        });
    }

    public void hide() {
        animate().cancel();
        setAlpha(1f);
        setVisibility(GONE);
        computers.removeAllViews();
    }

    public void setStatus(String message) {
        status.setText(message == null ? "" : message);
    }

    private void showCards() {
        computers.removeAllViews();
        computers.setVisibility(GONE);
        cardsRow.setVisibility(VISIBLE);
        title.setText("这台电视要做什么？");
    }

    /** More than one paired computer answered: let the user pick one with the remote. */
    public void showComputers(List<String> names) {
        computers.removeAllViews();
        if (names.isEmpty()) {
            showCards();
            return;
        }
        Context ctx = getContext();
        for (int i = 0; i < names.size(); i++) {
            final int index = i;
            TvTheme.FocusRow row = new TvTheme.FocusRow(ctx, names.get(i), null);
            row.setOnClickListener(v -> listener.onPickComputer(index));
            LayoutParams lp = new LayoutParams(LayoutParams.MATCH_PARENT, TvTheme.px(ctx, 112));
            lp.setMargins(0, TvTheme.px(ctx, 14), 0, TvTheme.px(ctx, 14));
            computers.addView(row, lp);
        }
        title.setText("控制哪台电脑？");
        cardsRow.setVisibility(GONE);
        computers.setVisibility(VISIBLE);
        computers.getChildAt(0).requestFocus();
    }
}
