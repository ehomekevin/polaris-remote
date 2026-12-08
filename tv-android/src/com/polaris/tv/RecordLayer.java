package com.polaris.tv;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Y1 L3 records on the P7 receiver socket (the TV twin of shared/tunnelCrypto.mjs createTunnelCipher). No android.*
 * imports.
 *
 * Record: type(1) | counter(8, big-endian) | ciphertext | tag(16). AES-256-GCM, nonce = 4-byte prefix || counter,
 * AAD = type || counter || "<tunnelId>|<dir>". Counters are strictly sequential: any gap, replay or bad tag throws and
 * the caller drops the socket. Every 2^20 records the key steps with HKDF('polaris-ku'). The receiver seals c2h and
 * opens h2c.
 */
public final class RecordLayer {
    public static final int TYPE_BINARY = 1;
    public static final int TYPE_CONTROL = 2;
    public static final int OVERHEAD = 25;
    public static final long REKEY_INTERVAL = 1L << 20;

    public static final class Record {
        public final int type;
        public final byte[] plaintext;

        Record(int type, byte[] plaintext) {
            this.type = type;
            this.plaintext = plaintext;
        }

        public String text() {
            return new String(plaintext, StandardCharsets.UTF_8);
        }
    }

    /** One direction's key schedule and counter. */
    static final class Direction {
        final String tunnelId;
        final String dir;
        final byte[] prefix;
        byte[] key;
        long epoch = 0;
        long counter = 0;

        Direction(byte[] K, String tunnelId, String dir) throws Exception {
            byte[] m = ReceiverHandshake.hkdf(K, null, "polaris-tunnel-v1|" + tunnelId + "|" + dir, 36);
            this.key = Arrays.copyOfRange(m, 0, 32);
            this.prefix = Arrays.copyOfRange(m, 32, 36);
            this.tunnelId = tunnelId;
            this.dir = dir;
        }

        byte[] keyFor(long ctr) throws Exception {
            long want = ctr / REKEY_INTERVAL;
            if (want < epoch) throw new IllegalStateException("tunnel-epoch-regressed");
            while (epoch < want) {
                key = ReceiverHandshake.hkdf(key, null, "polaris-ku", 32);
                epoch++;
            }
            return key;
        }

        byte[] aad(int type, byte[] ctrBuf) {
            byte[] label = (tunnelId + "|" + dir).getBytes(StandardCharsets.UTF_8);
            byte[] out = new byte[1 + 8 + label.length];
            out[0] = (byte) type;
            System.arraycopy(ctrBuf, 0, out, 1, 8);
            System.arraycopy(label, 0, out, 9, label.length);
            return out;
        }

        byte[] nonce(byte[] ctrBuf) {
            byte[] n = new byte[12];
            System.arraycopy(prefix, 0, n, 0, 4);
            System.arraycopy(ctrBuf, 0, n, 4, 8);
            return n;
        }
    }

    private final Direction out;
    private final Direction in;

    private RecordLayer(Direction out, Direction in) {
        this.out = out;
        this.in = in;
    }

    /** The receiver's end of the tunnel: seals c2h, opens h2c. */
    public static RecordLayer forReceiver(byte[] K, String tunnelId) throws Exception {
        return new RecordLayer(new Direction(K, tunnelId, "c2h"), new Direction(K, tunnelId, "h2c"));
    }

    /** The host's end (used only by the vector check). */
    public static RecordLayer forHost(byte[] K, String tunnelId) throws Exception {
        return new RecordLayer(new Direction(K, tunnelId, "h2c"), new Direction(K, tunnelId, "c2h"));
    }

    static byte[] directionKey(byte[] K, String tunnelId, String dir) throws Exception {
        return new Direction(K, tunnelId, dir).key;
    }

    static byte[] directionPrefix(byte[] K, String tunnelId, String dir) throws Exception {
        return new Direction(K, tunnelId, dir).prefix;
    }

    private static byte[] ctrBytes(long ctr) {
        byte[] b = new byte[8];
        for (int i = 7; i >= 0; i--) {
            b[i] = (byte) (ctr & 0xFF);
            ctr >>>= 8;
        }
        return b;
    }

    /**
     * Seals the next record. Callers that send from several threads must seal and enqueue under one lock, so records
     * reach the wire in counter order.
     */
    public synchronized byte[] seal(int type, byte[] plaintext) throws Exception {
        long ctr = out.counter;
        byte[] ctrBuf = ctrBytes(ctr);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(out.keyFor(ctr), "AES"), new GCMParameterSpec(128, out.nonce(ctrBuf)));
        c.updateAAD(out.aad(type, ctrBuf));
        byte[] ct = c.doFinal(plaintext);
        out.counter = ctr + 1;
        byte[] rec = new byte[1 + 8 + ct.length];
        rec[0] = (byte) type;
        System.arraycopy(ctrBuf, 0, rec, 1, 8);
        System.arraycopy(ct, 0, rec, 9, ct.length);
        return rec;
    }

    public byte[] sealText(String json) throws Exception {
        return seal(TYPE_CONTROL, json.getBytes(StandardCharsets.UTF_8));
    }

    /** Opens the next record; throws on a short, out-of-order, replayed or forged record. */
    public synchronized Record open(byte[] rec) throws Exception {
        if (rec == null || rec.length < OVERHEAD) throw new IllegalArgumentException("tunnel-record-short");
        int type = rec[0] & 0xFF;
        byte[] ctrBuf = Arrays.copyOfRange(rec, 1, 9);
        long ctr = 0;
        for (int i = 0; i < 8; i++) ctr = (ctr << 8) | (ctrBuf[i] & 0xFFL);
        if (ctr != in.counter) throw new IllegalStateException(ctr < in.counter ? "tunnel-record-replayed" : "tunnel-record-gap");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(in.keyFor(ctr), "AES"), new GCMParameterSpec(128, in.nonce(ctrBuf)));
        c.updateAAD(in.aad(type, ctrBuf));
        byte[] pt = c.doFinal(rec, 9, rec.length - 9);
        in.counter = ctr + 1;
        return new Record(type, pt);
    }
}
