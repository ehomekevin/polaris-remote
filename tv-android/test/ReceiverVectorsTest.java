import com.polaris.tv.HostPins;
import com.polaris.tv.ReceiverHandshake;
import com.polaris.tv.RecordLayer;

import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Properties;

/**
 * Runs the TV's android-free P7 classes against tests/fixtures/receiver-handshake-vectors.json (flattened to a
 * properties file by run-vectors.sh). Exit code 0 when every check passes.
 */
public final class ReceiverVectorsTest {
    private static int failures = 0;
    private static int passes = 0;

    private static void check(String name, boolean ok) {
        if (ok) {
            passes++;
        } else {
            failures++;
            System.out.println("[FAIL] " + name);
        }
    }

    private static void eq(String name, Object want, Object got) {
        boolean ok = want == null ? got == null : want.equals(got);
        if (!ok) System.out.println("       want=" + want + "\n       got =" + got);
        check(name, ok);
    }

    private static ReceiverHandshake.Signer scalarSigner(String dHex) throws Exception {
        final PrivateKey priv = ReceiverHandshake.privateKeyFromScalar(dHex);
        final String pub = ReceiverHandshake.publicKeyHexFromScalar(dHex);
        return new ReceiverHandshake.Signer() {
            public String publicKeyHex() { return pub; }
            public byte[] signDer(byte[] data) throws Exception {
                Signature s = Signature.getInstance("SHA256withECDSA");
                s.initSign(priv);
                s.update(data);
                return s.sign();
            }
        };
    }

    private static boolean throwsOn(Runnable r) {
        try { r.run(); return false; } catch (RuntimeException e) { return true; }
    }

    public static void main(String[] args) throws Exception {
        Properties v = new Properties();
        try (InputStreamReader in = new InputStreamReader(new FileInputStream(args[0]), StandardCharsets.UTF_8)) {
            v.load(in);
        }
        String recvPub = v.getProperty("receiver.publicKeyHex");
        String recvEphPub = v.getProperty("receiverEph.publicKeyHex");
        String hostPub = v.getProperty("host.publicKeyHex");
        String hostEphPub = v.getProperty("hostEph.publicKeyHex");

        // Keys
        eq("receiver public key from scalar", recvPub, ReceiverHandshake.publicKeyHexFromScalar(v.getProperty("receiver.d")));
        eq("receiver eph public key from scalar", recvEphPub, ReceiverHandshake.publicKeyHexFromScalar(v.getProperty("receiverEph.d")));
        eq("host public key from scalar", hostPub, ReceiverHandshake.publicKeyHexFromScalar(v.getProperty("host.d")));
        eq("host eph public key from scalar", hostEphPub, ReceiverHandshake.publicKeyHexFromScalar(v.getProperty("hostEph.d")));
        eq("host fingerprint", v.getProperty("hostFingerprint"), ReceiverHandshake.fingerprint(hostPub));

        // Transcripts
        String nonceR = v.getProperty("nonceR");
        String nonceH = v.getProperty("nonceH");
        eq("commit", v.getProperty("commit"), ReceiverHandshake.commit(nonceR, recvPub, recvEphPub));
        byte[] hostT = ReceiverHandshake.hostTranscript(recvPub, recvEphPub, v.getProperty("commit"), hostPub, hostEphPub, nonceH);
        eq("host transcript", v.getProperty("hostTranscript"), new String(hostT, StandardCharsets.UTF_8));
        byte[] recvT = ReceiverHandshake.receiverTranscript(hostT, v.getProperty("hostSig"), nonceR);
        eq("receiver transcript", v.getProperty("receiverTranscript"), new String(recvT, StandardCharsets.UTF_8));
        check("vector host signature verifies", ReceiverHandshake.verifyP1363(hostPub, hostT, v.getProperty("hostSig")));
        check("vector receiver signature verifies", ReceiverHandshake.verifyP1363(recvPub, recvT, v.getProperty("receiverSig")));
        check("signature over other bytes fails", !ReceiverHandshake.verifyP1363(hostPub, recvT, v.getProperty("hostSig")));

        // ECDH and derivations
        PrivateKey recvEph = ReceiverHandshake.privateKeyFromScalar(v.getProperty("receiverEph.d"));
        eq("ecdh secret", v.getProperty("ecdhSecret"), ReceiverHandshake.hex(ReceiverHandshake.ecdh(recvEph, hostEphPub)));
        check("ecdh rejects a point off the curve",
                throwsOn(() -> { try { ReceiverHandshake.ecdh(recvEph, "04" + hostEphPub.substring(2, 66) + "00".repeat(32)); } catch (Exception e) { throw new RuntimeException(e); } }));
        eq("sas code", v.getProperty("code"), ReceiverHandshake.sasCode(v.getProperty("hs")));

        // Full receiver handshake with the vector nonce and ephemeral key
        ReceiverHandshake hs = ReceiverHandshake.startWith(scalarSigner(v.getProperty("receiver.d")), nonceR, v.getProperty("receiverEph.d"));
        eq("handshake commit", v.getProperty("commit"), hs.commit());
        eq("handshake ephPub", recvEphPub, hs.ephPub());
        ReceiverHandshake.Result r = hs.answer("p256", "p256", hostPub, hostEphPub, nonceH, v.getProperty("hostSig"), "");
        check("handshake ok (" + r.reason + ")", r.ok);
        eq("hs", v.getProperty("hs"), r.hs);
        eq("K", v.getProperty("K"), r.k == null ? null : ReceiverHandshake.hex(r.k));
        eq("code", v.getProperty("code"), r.code);
        eq("tunnelId", v.getProperty("tunnelId"), r.tunnelId);
        eq("auth nonceR", nonceR, r.nonceR);
        check("auth signature verifies under the receiver key", ReceiverHandshake.verifyP1363(recvPub, recvT, r.sig));
        ReceiverHandshake.Result pinnedOk = hs.answer("p256", "p256", hostPub, hostEphPub, nonceH, v.getProperty("hostSig"), hostPub);
        check("pinned host accepted", pinnedOk.ok);
        ReceiverHandshake.Result wrongPin = hs.answer("p256", "p256", hostPub, hostEphPub, nonceH, v.getProperty("hostSig"), recvPub);
        eq("other pinned host refused", "host-key-changed", wrongPin.reason);
        String badSig = (v.getProperty("hostSig").charAt(0) == '0' ? "1" : "0") + v.getProperty("hostSig").substring(1);
        eq("forged host signature refused", "bad-host-signature",
                hs.answer("p256", "p256", hostPub, hostEphPub, nonceH, badSig, "").reason);
        eq("other nonceH refused", "bad-host-signature",
                hs.answer("p256", "p256", hostPub, hostEphPub, "00000000000000000000000000000000", v.getProperty("hostSig"), "").reason);
        eq("ed25519 host refused", "unsupported-challenge",
                hs.answer("ed25519", "p256", hostPub, hostEphPub, nonceH, v.getProperty("hostSig"), "").reason);

        // DER <-> P1363
        byte[] p1363 = ReceiverHandshake.unhex(v.getProperty("hostSig"));
        eq("der round trip", v.getProperty("hostSig"), ReceiverHandshake.hex(ReceiverHandshake.derToP1363(ReceiverHandshake.p1363ToDer(p1363))));

        // Record layer
        byte[] K = ReceiverHandshake.unhex(v.getProperty("K"));
        String tunnelId = v.getProperty("tunnelId");
        RecordLayer recv = RecordLayer.forReceiver(K, tunnelId);
        RecordLayer host = RecordLayer.forHost(K, tunnelId);
        int n = Integer.parseInt(v.getProperty("records.length"));
        for (int i = 0; i < n; i++) {
            String p = "records." + i + ".";
            int type = Integer.parseInt(v.getProperty(p + "type"));
            byte[] plain = v.getProperty(p + "plaintextHex") != null
                    ? ReceiverHandshake.unhex(v.getProperty(p + "plaintextHex"))
                    : v.getProperty(p + "plaintextUtf8").getBytes(StandardCharsets.UTF_8);
            String want = v.getProperty(p + "record");
            if ("c2h".equals(v.getProperty(p + "dir"))) {
                eq("record " + i + " sealed by the receiver", want, ReceiverHandshake.hex(recv.seal(type, plain)));
                RecordLayer.Record got = host.open(ReceiverHandshake.unhex(want));
                eq("record " + i + " opened by the host", ReceiverHandshake.hex(plain), ReceiverHandshake.hex(got.plaintext));
            } else {
                RecordLayer.Record got = recv.open(ReceiverHandshake.unhex(want));
                eq("record " + i + " type", type, got.type);
                eq("record " + i + " opened by the receiver", ReceiverHandshake.hex(plain), ReceiverHandshake.hex(got.plaintext));
            }
        }
        // Replay, gap and tamper on a fresh pair
        RecordLayer a = RecordLayer.forHost(K, tunnelId);
        RecordLayer b = RecordLayer.forReceiver(K, tunnelId);
        byte[] r0 = a.seal(RecordLayer.TYPE_BINARY, new byte[]{1, 2, 3});
        byte[] r1 = a.seal(RecordLayer.TYPE_BINARY, new byte[]{4});
        byte[] r2 = a.seal(RecordLayer.TYPE_BINARY, new byte[]{5});
        b.open(r0);
        check("replayed record refused", throwsOn(() -> { try { b.open(r0); } catch (Exception e) { throw new RuntimeException(e); } }));
        check("skipped record refused", throwsOn(() -> { try { b.open(r2); } catch (Exception e) { throw new RuntimeException(e); } }));
        byte[] tampered = r1.clone();
        tampered[tampered.length - 1] ^= 1;
        check("tampered record refused", throwsOn(() -> { try { b.open(tampered); } catch (Exception e) { throw new RuntimeException(e); } }));
        byte[] retyped = r1.clone();
        retyped[0] = (byte) RecordLayer.TYPE_CONTROL;
        check("record type is authenticated", throwsOn(() -> { try { b.open(retyped); } catch (Exception e) { throw new RuntimeException(e); } }));
        RecordLayer wrongTunnel = RecordLayer.forReceiver(K, "ss|00000000000000000000000000000000");
        check("record bound to its tunnel id", throwsOn(() -> { try { wrongTunnel.open(r0); } catch (Exception e) { throw new RuntimeException(e); } }));

        // Host pins
        HostPins pins = HostPins.parse("");
        check("no pins at first", pins.isEmpty());
        pins.pin(hostPub, "书房 Mac|测试", "ws://192.168.1.5:9446", 1234L);
        HostPins back = HostPins.parse(pins.serialize() + "garbage line\n");
        HostPins.Pin p = back.byFingerprint(ReceiverHandshake.fingerprint(hostPub));
        check("pin found by beacon fingerprint", p != null);
        eq("pin name survives", "书房 Mac|测试", p == null ? null : p.hostName);
        eq("pin address survives", "ws://192.168.1.5:9446", p == null ? null : p.lastAddr);
        check("pin found by address", back.byAddr("ws://192.168.1.5:9446") != null);
        check("unknown fingerprint not pinned", back.byFingerprint("POLARIS-0000-0000-0000-0000") == null);
        check("forget removes the pin", back.forget(hostPub) && back.isEmpty());

        // Invites from a computer (UDP 9448)
        eq("invite to the sender itself", "", com.polaris.tv.InvitePolicy.checkTarget("ws://192.168.1.5:9446", "192.168.1.5"));
        eq("invite redirecting elsewhere", "target-not-sender", com.polaris.tv.InvitePolicy.checkTarget("ws://192.168.1.9:9446", "192.168.1.5"));
        eq("invite with a path", "bad-target", com.polaris.tv.InvitePolicy.checkTarget("ws://192.168.1.5:9446/x", "192.168.1.5"));
        eq("invite to wss/hostname", "bad-target", com.polaris.tv.InvitePolicy.checkTarget("wss://evil.example:443", "192.168.1.5"));
        eq("invite bad octet", "bad-target", com.polaris.tv.InvitePolicy.checkTarget("ws://192.168.1.300:9446", "192.168.1.300"));
        com.polaris.tv.InvitePolicy rate = new com.polaris.tv.InvitePolicy();
        check("first invite allowed", rate.allow(10_000L));
        check("second invite within 3 s refused", !rate.allow(11_000L));
        check("invite after 3 s allowed", rate.allow(13_500L));
        eq("streaming elsewhere is busy", "busy", com.polaris.tv.InvitePolicy.decide("POLARIS-A", "POLARIS-B", true, true));
        eq("streaming to the inviter", "already-connected", com.polaris.tv.InvitePolicy.decide("POLARIS-A", "POLARIS-A", true, true));
        eq("unknown computer with a pin asks on the TV", "confirm-on-tv", com.polaris.tv.InvitePolicy.decide("POLARIS-A", "", false, true));
        eq("pinned computer connects", "connect", com.polaris.tv.InvitePolicy.decide("POLARIS-A", "", true, true));
        eq("first computer connects", "connect", com.polaris.tv.InvitePolicy.decide("POLARIS-A", "", false, false));

        // TV control mode (receiver-control-vectors.json, prefix ctl.)
        int nk = Integer.parseInt(v.getProperty("ctl.keys.length", "0"));
        check("control key vectors present", nk > 20);
        for (int i = 0; i < nk; i++) {
            int code = Integer.parseInt(v.getProperty("ctl.keys." + i + ".0"));
            eq("key " + code, v.getProperty("ctl.keys." + i + ".1"), com.polaris.tv.InputMapper.domCode(code));
        }
        int nu = Integer.parseInt(v.getProperty("ctl.unmappedKeys.length", "0"));
        for (int i = 0; i < nu; i++) {
            int code = Integer.parseInt(v.getProperty("ctl.unmappedKeys." + i));
            eq("unmapped key " + code, null, com.polaris.tv.InputMapper.domCode(code));
        }
        int nm = Integer.parseInt(v.getProperty("ctl.mods.length", "0"));
        for (int i = 0; i < nm; i++) {
            int meta = Integer.parseInt(v.getProperty("ctl.mods." + i + ".0"));
            int nmods = Integer.parseInt(v.getProperty("ctl.mods." + i + ".1.length", "0"));
            java.util.List<String> want = new java.util.ArrayList<>();
            for (int j = 0; j < nmods; j++) want.add(v.getProperty("ctl.mods." + i + ".1." + j));
            eq("mods " + meta, want, com.polaris.tv.InputMapper.mods(meta));
        }
        int nb = Integer.parseInt(v.getProperty("ctl.buttons.length", "0"));
        for (int i = 0; i < nb; i++) {
            int bit = Integer.parseInt(v.getProperty("ctl.buttons." + i + ".0"));
            String want = v.getProperty("ctl.buttons." + i + ".1");
            eq("button " + bit, "null".equals(want) ? null : want, com.polaris.tv.InputMapper.buttonName(bit));
        }
        int ne = Integer.parseInt(v.getProperty("ctl.encode.length", "0"));
        java.util.List<String> encoded = new java.util.ArrayList<>();
        for (int i = 0; i < ne; i++) {
            String q = "ctl.encode." + i + ".";
            String kind = v.getProperty(q + "kind");
            String got;
            if ("move".equals(kind)) {
                got = com.polaris.tv.InputMapper.move(Double.parseDouble(v.getProperty(q + "x")), Double.parseDouble(v.getProperty(q + "y")));
            } else if ("button".equals(kind)) {
                got = com.polaris.tv.InputMapper.button(v.getProperty(q + "b"), Boolean.parseBoolean(v.getProperty(q + "down")),
                        Double.parseDouble(v.getProperty(q + "x")), Double.parseDouble(v.getProperty(q + "y")), Integer.parseInt(v.getProperty(q + "c")));
            } else if ("wheel".equals(kind)) {
                got = com.polaris.tv.InputMapper.wheel(Integer.parseInt(v.getProperty(q + "dx")), Integer.parseInt(v.getProperty(q + "dy")));
            } else if ("key".equals(kind)) {
                got = com.polaris.tv.InputMapper.key(v.getProperty(q + "code"), Boolean.parseBoolean(v.getProperty(q + "down")),
                        com.polaris.tv.InputMapper.mods(Integer.parseInt(v.getProperty(q + "meta"))));
            } else {
                got = com.polaris.tv.InputMapper.releaseAll();
            }
            eq("encode " + i + " " + kind, v.getProperty(q + "out"), got);
            encoded.add(got);
        }
        eq("control batch", v.getProperty("ctl.batch.out"), com.polaris.tv.InputMapper.batch(v.getProperty("ctl.batch.token"),
                Long.parseLong(v.getProperty("ctl.batch.seq")), java.util.Arrays.asList(encoded.get(0), encoded.get(ne - 1))));

        System.out.println("receiver vectors (JVM): " + passes + " passed, " + failures + " failed");
        System.exit(failures == 0 ? 0 : 1);
    }
}
