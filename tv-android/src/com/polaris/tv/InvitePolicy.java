package com.polaris.tv;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Rules for "the computer invites this TV" (UDP 9448, P7). No android.* imports, so the JVM vector check covers it.
 *
 * An invite only makes the TV start the normal handshake with the inviting computer, so the checks here are about not
 * being steered: the target must be the sender's own IP (no redirect to a third machine), invites are rate limited,
 * and a running stream is never dropped for one.
 */
public final class InvitePolicy {
    public static final int PORT = 9448;
    public static final long MIN_INTERVAL_MS = 3000L;

    private static final Pattern WS_BASE = Pattern.compile("^ws://(\\d{1,3}(?:\\.\\d{1,3}){3}):(\\d{1,5})$");

    private long lastAcceptedAtMs = -MIN_INTERVAL_MS;

    /** "" when wsBase is ws://<senderIp>:<port>, else the reason it is refused. */
    public static String checkTarget(String wsBase, String senderIp) {
        if (wsBase == null || senderIp == null) return "bad-target";
        Matcher m = WS_BASE.matcher(wsBase.trim());
        if (!m.matches()) return "bad-target";
        for (String part : m.group(1).split("\\.")) {
            if (Integer.parseInt(part) > 255) return "bad-target";
        }
        int port = Integer.parseInt(m.group(2));
        if (port < 1 || port > 65535) return "bad-target";
        if (!m.group(1).equals(senderIp.trim())) return "target-not-sender";
        return "";
    }

    /** True at most once per MIN_INTERVAL_MS. */
    public synchronized boolean allow(long nowMs) {
        if (nowMs - lastAcceptedAtMs < MIN_INTERVAL_MS) return false;
        lastAcceptedAtMs = nowMs;
        return true;
    }

    /**
     * What to do with a well-formed invite. streamingFp: the computer currently streaming to this TV ("" if none);
     * pinned: the inviting computer is pinned; anyPins: some computer is pinned.
     */
    public static String decide(String hostFp, String streamingFp, boolean pinned, boolean anyPins) {
        if (streamingFp != null && !streamingFp.isEmpty()) {
            return streamingFp.equalsIgnoreCase(hostFp) ? "already-connected" : "busy";
        }
        if (anyPins && !pinned) return "confirm-on-tv";
        return "connect";
    }
}
