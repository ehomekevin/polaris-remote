package com.polaris.tv;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPrivateKeySpec;
import java.security.spec.ECPublicKeySpec;
import java.util.Arrays;
import java.util.Map;
import java.util.TreeMap;

import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * P7 receiver handshake, receiver side (the TV twin of shared/receiverHandshake.mjs). No android.* imports, so the
 * vector check (tv-android/test) runs it on a plain JVM against tests/fixtures/receiver-handshake-vectors.json.
 *
 *   M1 hello     { v:2, alg:'p256', publicKeyHex, runtime:'tv', name, keyProtection, kex:'p256', ephPub, commit, screen }
 *   M2 challenge { v:2, hostAlg, hostPub, hostName, kex, hostEphPub, nonceH, sig, ... }
 *   M3 auth      { v:2, nonceR, sig }
 *
 * The receiver commits to nonceR in M1 and reveals it in M3; both ends derive hs, K and the six-digit code.
 */
public final class ReceiverHandshake {
    public static final int VERSION = 2;
    public static final String PROTO = "polaris-ss-hs-v1";

    /** The receiver's long-term P-256 key: Android Keystore on the TV, a raw scalar in the vector check. */
    public interface Signer {
        /** Uncompressed point, 130 lowercase hex. */
        String publicKeyHex();

        /** SHA256withECDSA over data, DER encoded (what java.security.Signature returns). */
        byte[] signDer(byte[] data) throws Exception;
    }

    public static final class Result {
        public boolean ok;
        public String reason = "";
        public String nonceR = "";
        /** M3 signature, P1363 hex. */
        public String sig = "";
        public String hostPub = "";
        public byte[] k;
        public String hs = "";
        public String code = "";
        public String tunnelId = "";

        static Result fail(String reason) {
            Result r = new Result();
            r.ok = false;
            r.reason = reason;
            return r;
        }
    }

    private final Signer signer;
    private final String publicKeyHex;
    private final String nonceR;
    private final PrivateKey ephPrivate;
    private final String ephPub;
    private final String commit;

    private ReceiverHandshake(Signer signer, String nonceR, PrivateKey ephPrivate, String ephPub) {
        this.signer = signer;
        this.publicKeyHex = signer.publicKeyHex().toLowerCase();
        this.nonceR = nonceR.toLowerCase();
        this.ephPrivate = ephPrivate;
        this.ephPub = ephPub;
        this.commit = commit(this.nonceR, this.publicKeyHex, ephPub);
    }

    /** A fresh handshake: random nonceR and a software ephemeral key (Keystore ECDH needs API 31). */
    public static ReceiverHandshake start(Signer signer) throws Exception {
        byte[] n = new byte[16];
        new SecureRandom().nextBytes(n);
        KeyPair eph = generateP256();
        return new ReceiverHandshake(signer, hex(n), eph.getPrivate(), publicKeyHex((ECPublicKey) eph.getPublic()));
    }

    /** Deterministic handshake for the test vectors. */
    public static ReceiverHandshake startWith(Signer signer, String nonceR, String ephScalarHex) throws Exception {
        PrivateKey eph = privateKeyFromScalar(ephScalarHex);
        return new ReceiverHandshake(signer, nonceR, eph, publicKeyHexFromScalar(ephScalarHex));
    }

    public String publicKeyHex() {
        return publicKeyHex;
    }

    public String ephPub() {
        return ephPub;
    }

    public String commit() {
        return commit;
    }

    /**
     * M2 → M3. pinnedHostPub, when non-empty, must equal the challenge's host key. Returns the auth fields and K / hs /
     * code / tunnelId, or ok=false with a reason; the caller closes the socket on failure.
     */
    public Result answer(String hostAlg, String kex, String hostPub, String hostEphPub, String nonceH, String hostSig,
                         String pinnedHostPub) {
        try {
            if (!"p256".equals(hostAlg) || !"p256".equals(kex)) return Result.fail("unsupported-challenge");
            String hp = lower(hostPub);
            String hep = lower(hostEphPub);
            String nh = lower(nonceH);
            String hsig = lower(hostSig);
            if (!isP256Hex(hp) || !isP256Hex(hep) || !nh.matches("[0-9a-f]{32}")) return Result.fail("invalid-challenge");
            if (pinnedHostPub != null && !pinnedHostPub.isEmpty() && !lower(pinnedHostPub).equals(hp)) {
                return Result.fail("host-key-changed");
            }
            byte[] hostTranscript = hostTranscript(publicKeyHex, ephPub, commit, hp, hep, nh);
            if (!hsig.matches("[0-9a-f]{128}") || !verifyP1363(hp, hostTranscript, hsig)) return Result.fail("bad-host-signature");
            byte[] secret = ecdh(ephPrivate, hep);
            byte[] receiverTranscript = receiverTranscript(hostTranscript, hsig, nonceR);
            String sig = hex(derToP1363(signer.signDer(receiverTranscript)));
            Result r = new Result();
            r.ok = true;
            r.nonceR = nonceR;
            r.sig = sig;
            r.hostPub = hp;
            byte[] hsBytes = sha256(receiverTranscript);
            r.hs = hex(hsBytes);
            r.k = hkdf(secret, hsBytes, "polaris-ss-k-v1", 32);
            r.code = sasCode(r.hs);
            r.tunnelId = "ss|" + r.hs.substring(0, 32);
            return r;
        } catch (Exception e) {
            return Result.fail("handshake-error: " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------
    // Transcripts and derivations (byte-identical to the Node module)
    // ------------------------------------------------------------------

    public static String commit(String nonceR, String publicKeyHex, String ephPub) {
        return hex(sha256(utf8("polaris-ss-commit-v1|" + lower(nonceR) + "|" + lower(publicKeyHex) + "|" + lower(ephPub))));
    }

    public static byte[] hostTranscript(String receiverPub, String receiverEphPub, String commit, String hostPub,
                                        String hostEphPub, String nonceH) {
        Map<String, String> m = new TreeMap<>();
        m.put("p", PROTO);
        m.put("role", "host");
        m.put("receiverAlg", "p256");
        m.put("receiverPub", lower(receiverPub));
        m.put("receiverEphPub", lower(receiverEphPub));
        m.put("commit", lower(commit));
        m.put("hostAlg", "p256");
        m.put("hostPub", lower(hostPub));
        m.put("hostEphPub", lower(hostEphPub));
        m.put("nonceH", lower(nonceH));
        return utf8(canonical(m));
    }

    public static byte[] receiverTranscript(byte[] hostTranscript, String hostSigHex, String nonceR) {
        Map<String, String> m = new TreeMap<>();
        m.put("p", PROTO);
        m.put("role", "receiver");
        m.put("hostT", hex(sha256(hostTranscript)));
        m.put("hostSigHash", hex(sha256(utf8(lower(hostSigHex)))));
        m.put("nonceR", lower(nonceR));
        return utf8(canonical(m));
    }

    public static String sasCode(String hs) {
        byte[] d = sha256(utf8("polaris-ss-sas-v1|" + hs));
        long u = ((d[0] & 0xFFL) << 24) | ((d[1] & 0xFFL) << 16) | ((d[2] & 0xFFL) << 8) | (d[3] & 0xFFL);
        String s = Long.toString(u % 1_000_000L);
        while (s.length() < 6) s = "0" + s;
        return s;
    }

    /** POLARIS-XXXX-XXXX-XXXX-XXXX over the raw key bytes, as computePublicKeyFingerprint in shared/peerTrust.mjs. */
    public static String fingerprint(String publicKeyHex) {
        String d = hex(sha256(unhex(lower(publicKeyHex)))).toUpperCase().substring(0, 16);
        return "POLARIS-" + d.substring(0, 4) + "-" + d.substring(4, 8) + "-" + d.substring(8, 12) + "-" + d.substring(12, 16);
    }

    /** JSON.stringify of a flat string map with sorted keys (canonicalStringify in shared/sessionBinding.mjs). */
    public static String canonical(Map<String, String> m) {
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, String> e : new TreeMap<>(m).entrySet()) {
            if (!first) sb.append(',');
            first = false;
            jsonString(sb, e.getKey());
            sb.append(':');
            jsonString(sb, e.getValue());
        }
        return sb.append('}').toString();
    }

    private static void jsonString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        sb.append('"');
    }

    public static byte[] hkdf(byte[] ikm, byte[] salt, String info, int length) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        // An empty salt means HashLen zero bytes (RFC 5869); HMAC pads short keys with zeros, so this is the same key.
        byte[] s = (salt == null || salt.length == 0) ? new byte[32] : salt;
        mac.init(new SecretKeySpec(s, "HmacSHA256"));
        byte[] prk = mac.doFinal(ikm);
        mac.init(new SecretKeySpec(prk, "HmacSHA256"));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] t = new byte[0];
        byte[] infoBytes = utf8(info);
        for (int i = 1; out.size() < length; i++) {
            mac.update(t);
            mac.update(infoBytes);
            mac.update((byte) i);
            t = mac.doFinal();
            out.write(t, 0, t.length);
        }
        return Arrays.copyOf(out.toByteArray(), length);
    }

    // ------------------------------------------------------------------
    // P-256
    // ------------------------------------------------------------------

    private static volatile ECParameterSpec p256Params;

    static ECParameterSpec p256() throws Exception {
        ECParameterSpec p = p256Params;
        if (p == null) {
            p = ((ECPublicKey) generateP256().getPublic()).getParams();
            p256Params = p;
        }
        return p;
    }

    public static KeyPair generateP256() throws Exception {
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"), new SecureRandom());
        return g.generateKeyPair();
    }

    public static String publicKeyHex(ECPublicKey pub) {
        ECPoint w = pub.getW();
        return "04" + hex(fixed32(w.getAffineX())) + hex(fixed32(w.getAffineY()));
    }

    public static PrivateKey privateKeyFromScalar(String dHex) throws Exception {
        return KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(new BigInteger(1, unhex(dHex)), p256()));
    }

    /** Public point for a raw scalar: double-and-add on the curve (test vectors only, not constant time). */
    public static String publicKeyHexFromScalar(String dHex) throws Exception {
        ECParameterSpec ps = p256();
        BigInteger p = ((ECFieldFp) ps.getCurve().getField()).getP();
        BigInteger a = ps.getCurve().getA();
        BigInteger k = new BigInteger(1, unhex(dHex));
        BigInteger[] r = null;
        BigInteger[] q = new BigInteger[]{ps.getGenerator().getAffineX(), ps.getGenerator().getAffineY()};
        for (int i = k.bitLength() - 1; i >= 0; i--) {
            if (r != null) r = add(r, r, p, a);
            if (k.testBit(i)) r = (r == null) ? q : add(r, q, p, a);
        }
        return "04" + hex(fixed32(r[0])) + hex(fixed32(r[1]));
    }

    private static BigInteger[] add(BigInteger[] P, BigInteger[] Q, BigInteger p, BigInteger a) {
        BigInteger l;
        if (P[0].equals(Q[0]) && P[1].equals(Q[1])) {
            l = P[0].pow(2).multiply(BigInteger.valueOf(3)).add(a).multiply(P[1].shiftLeft(1).modInverse(p)).mod(p);
        } else {
            l = Q[1].subtract(P[1]).multiply(Q[0].subtract(P[0]).modInverse(p)).mod(p);
        }
        BigInteger x = l.pow(2).subtract(P[0]).subtract(Q[0]).mod(p);
        BigInteger y = l.multiply(P[0].subtract(x)).subtract(P[1]).mod(p);
        return new BigInteger[]{x, y};
    }

    public static boolean isP256Hex(String h) {
        return h != null && h.matches("04[0-9a-f]{128}");
    }

    /** Parses an uncompressed point and checks it lies on P-256 (KeyFactory does not always check). */
    public static PublicKey publicKeyFromHex(String hexPub) throws Exception {
        String h = lower(hexPub);
        if (!isP256Hex(h)) throw new IllegalArgumentException("invalid-p256-key");
        byte[] raw = unhex(h);
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(raw, 1, 33));
        BigInteger y = new BigInteger(1, Arrays.copyOfRange(raw, 33, 65));
        ECParameterSpec ps = p256();
        BigInteger p = ((ECFieldFp) ps.getCurve().getField()).getP();
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0) throw new IllegalArgumentException("invalid-p256-key");
        BigInteger lhs = y.pow(2).mod(p);
        BigInteger rhs = x.pow(3).add(ps.getCurve().getA().multiply(x)).add(ps.getCurve().getB()).mod(p);
        if (!lhs.equals(rhs)) throw new IllegalArgumentException("point-not-on-curve");
        return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), ps));
    }

    /** ECDH x coordinate (32 bytes), as WebCrypto deriveBits(256) and Node diffieHellman return. */
    public static byte[] ecdh(PrivateKey priv, String peerPubHex) throws Exception {
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(priv);
        ka.doPhase(publicKeyFromHex(peerPubHex), true);
        byte[] s = ka.generateSecret();
        if (s.length > 32) s = Arrays.copyOfRange(s, s.length - 32, s.length);
        if (s.length < 32) {
            byte[] padded = new byte[32];
            System.arraycopy(s, 0, padded, 32 - s.length, s.length);
            s = padded;
        }
        boolean allZero = true;
        for (byte b : s) if (b != 0) { allZero = false; break; }
        if (allZero) throw new IllegalStateException("weak-ephemeral-key");
        return s;
    }

    public static boolean verifyP1363(String pubHex, byte[] data, String sigHex) {
        try {
            Signature v = Signature.getInstance("SHA256withECDSA");
            v.initVerify(publicKeyFromHex(pubHex));
            v.update(data);
            return v.verify(p1363ToDer(unhex(sigHex)));
        } catch (Exception e) {
            return false;
        }
    }

    public static byte[] derToP1363(byte[] der) {
        // SEQUENCE { INTEGER r, INTEGER s }, short-form lengths (a P-256 signature is at most 72 bytes).
        int i = 0;
        if (der[i++] != 0x30) throw new IllegalArgumentException("bad-der");
        int seqLen = der[i++] & 0xFF;
        if (seqLen == 0x81) i++;
        byte[] out = new byte[64];
        for (int part = 0; part < 2; part++) {
            if (der[i++] != 0x02) throw new IllegalArgumentException("bad-der");
            int len = der[i++] & 0xFF;
            int start = i;
            int n = len;
            while (n > 32 && der[start] == 0) { start++; n--; }
            if (n > 32) throw new IllegalArgumentException("bad-der");
            System.arraycopy(der, start, out, part * 32 + (32 - n), n);
            i += len;
        }
        return out;
    }

    public static byte[] p1363ToDer(byte[] sig) {
        if (sig.length != 64) throw new IllegalArgumentException("bad-sig");
        byte[] r = derInt(Arrays.copyOfRange(sig, 0, 32));
        byte[] s = derInt(Arrays.copyOfRange(sig, 32, 64));
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        o.write(0x30);
        o.write(r.length + s.length);
        o.write(r, 0, r.length);
        o.write(s, 0, s.length);
        return o.toByteArray();
    }

    private static byte[] derInt(byte[] v) {
        int i = 0;
        while (i < v.length - 1 && v[i] == 0) i++;
        boolean pad = (v[i] & 0x80) != 0;
        int n = v.length - i;
        byte[] out = new byte[2 + (pad ? 1 : 0) + n];
        out[0] = 0x02;
        out[1] = (byte) (n + (pad ? 1 : 0));
        System.arraycopy(v, i, out, 2 + (pad ? 1 : 0), n);
        return out;
    }

    // ------------------------------------------------------------------
    // Bytes
    // ------------------------------------------------------------------

    static byte[] fixed32(BigInteger v) {
        byte[] b = v.toByteArray();
        if (b.length == 32) return b;
        byte[] out = new byte[32];
        if (b.length > 32) System.arraycopy(b, b.length - 32, out, 0, 32);
        else System.arraycopy(b, 0, out, 32 - b.length, b.length);
        return out;
    }

    public static byte[] sha256(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(data);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    static String lower(String s) {
        return s == null ? "" : s.trim().toLowerCase();
    }

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    public static String hex(byte[] b) {
        char[] c = new char[b.length * 2];
        for (int i = 0; i < b.length; i++) {
            c[i * 2] = HEX[(b[i] >> 4) & 0xF];
            c[i * 2 + 1] = HEX[b[i] & 0xF];
        }
        return new String(c);
    }

    public static byte[] unhex(String s) {
        int n = s.length() / 2;
        byte[] out = new byte[n];
        for (int i = 0; i < n; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }
}
