package com.polaris.tv;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;

/**
 * The TV's long-term P7 receiver key: P-256 in the Android Keystore (alias polaris_receiver_v1, sign only, SHA-256),
 * never exported. If the Keystore cannot make or load the key this throws: the app reports it instead of falling back
 * to a software key (the hosts would record 'keystore' protection that is not there).
 */
public final class ReceiverIdentity implements ReceiverHandshake.Signer {
    public static final String ALIAS = "polaris_receiver_v1";
    private static final String PROVIDER = "AndroidKeyStore";

    private final PrivateKey privateKey;
    private final String publicKeyHex;

    private ReceiverIdentity(PrivateKey privateKey, String publicKeyHex) {
        this.privateKey = privateKey;
        this.publicKeyHex = publicKeyHex;
    }

    public static ReceiverIdentity loadOrCreate() throws Exception {
        KeyStore ks = KeyStore.getInstance(PROVIDER);
        ks.load(null);
        if (!ks.containsAlias(ALIAS)) {
            KeyPairGenerator g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER);
            g.initialize(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .build());
            g.generateKeyPair();
        }
        KeyStore.Entry entry = ks.getEntry(ALIAS, null);
        if (!(entry instanceof KeyStore.PrivateKeyEntry)) throw new IllegalStateException("keystore-entry-missing");
        KeyStore.PrivateKeyEntry pke = (KeyStore.PrivateKeyEntry) entry;
        Certificate cert = pke.getCertificate();
        if (cert == null || !(cert.getPublicKey() instanceof ECPublicKey)) throw new IllegalStateException("keystore-public-key-missing");
        return new ReceiverIdentity(pke.getPrivateKey(), ReceiverHandshake.publicKeyHex((ECPublicKey) cert.getPublicKey()));
    }

    /** Removes the key: the next start makes a new one, and every host has to be paired again. */
    public static void delete() {
        try {
            KeyStore ks = KeyStore.getInstance(PROVIDER);
            ks.load(null);
            ks.deleteEntry(ALIAS);
        } catch (Exception ignored) {
        }
    }

    @Override
    public String publicKeyHex() {
        return publicKeyHex;
    }

    @Override
    public byte[] signDer(byte[] data) throws Exception {
        Signature s = Signature.getInstance("SHA256withECDSA");
        s.initSign(privateKey);
        s.update(data);
        return s.sign();
    }
}
