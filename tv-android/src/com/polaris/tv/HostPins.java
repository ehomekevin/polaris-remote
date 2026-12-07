package com.polaris.tv;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Hosts this TV has paired with (P7): the host's receiver-facing P-256 key, its name, when it was paired and the last
 * address it answered on. No android.* imports; MainActivity persists serialize() in SharedPreferences.
 *
 * Rules (networking.md P7): discovery prefers a pinned host (beacon receiverKeyFp); a new host while one is already
 * pinned needs an explicit OK on the remote; a pinned host is never reached over the legacy plaintext path.
 */
public final class HostPins {
    public static final class Pin {
        public final String hostPub;
        public final String fingerprint;
        public String hostName;
        public long pairedAt;
        public String lastAddr;

        Pin(String hostPub, String hostName, long pairedAt, String lastAddr) {
            this.hostPub = hostPub;
            this.fingerprint = ReceiverHandshake.fingerprint(hostPub);
            this.hostName = hostName == null ? "" : hostName;
            this.pairedAt = pairedAt;
            this.lastAddr = lastAddr == null ? "" : lastAddr;
        }
    }

    private final List<Pin> pins = new ArrayList<>();

    /** One pin per line: hostPub | pairedAt | hex(utf8 name) | hex(utf8 lastAddr). Unreadable lines are skipped. */
    public static HostPins parse(String stored) {
        HostPins hp = new HostPins();
        if (stored == null) return hp;
        for (String line : stored.split("\n")) {
            String[] f = line.trim().split("\\|", -1);
            if (f.length < 4 || !ReceiverHandshake.isP256Hex(f[0])) continue;
            try {
                hp.pins.add(new Pin(f[0], fromHex(f[2]), Long.parseLong(f[1]), fromHex(f[3])));
            } catch (Exception ignored) {
                // skip a damaged line rather than lose the others
            }
        }
        return hp;
    }

    public synchronized String serialize() {
        StringBuilder sb = new StringBuilder();
        for (Pin p : pins) {
            sb.append(p.hostPub).append('|').append(p.pairedAt).append('|')
                    .append(toHex(p.hostName)).append('|').append(toHex(p.lastAddr)).append('\n');
        }
        return sb.toString();
    }

    public synchronized boolean isEmpty() {
        return pins.isEmpty();
    }

    public synchronized List<Pin> all() {
        return new ArrayList<>(pins);
    }

    public synchronized Pin byPub(String hostPub) {
        String h = ReceiverHandshake.lower(hostPub);
        for (Pin p : pins) if (p.hostPub.equals(h)) return p;
        return null;
    }

    public synchronized Pin byFingerprint(String fp) {
        if (fp == null || fp.isEmpty()) return null;
        for (Pin p : pins) if (p.fingerprint.equalsIgnoreCase(fp.trim())) return p;
        return null;
    }

    /** The pin last reached at this address (host:port), if any: such an address never gets the legacy path. */
    public synchronized Pin byAddr(String addr) {
        if (addr == null || addr.isEmpty()) return null;
        for (Pin p : pins) if (p.lastAddr.equals(addr)) return p;
        return null;
    }

    public synchronized Pin pin(String hostPub, String hostName, String addr, long nowMs) {
        Pin p = byPub(hostPub);
        if (p == null) {
            p = new Pin(ReceiverHandshake.lower(hostPub), hostName, nowMs, addr);
            pins.add(p);
        } else {
            if (hostName != null && !hostName.isEmpty()) p.hostName = hostName;
            if (addr != null && !addr.isEmpty()) p.lastAddr = addr;
        }
        return p;
    }

    /** Records the address a pinned host answered on (after a successful handshake). */
    public synchronized void touch(String hostPub, String addr) {
        Pin p = byPub(hostPub);
        if (p != null && addr != null && !addr.isEmpty()) p.lastAddr = addr;
    }

    public synchronized boolean forget(String hostPub) {
        Pin p = byPub(hostPub);
        return p != null && pins.remove(p);
    }

    private static String toHex(String s) {
        return ReceiverHandshake.hex(s.getBytes(StandardCharsets.UTF_8));
    }

    private static String fromHex(String h) {
        return new String(ReceiverHandshake.unhex(h), StandardCharsets.UTF_8);
    }
}
