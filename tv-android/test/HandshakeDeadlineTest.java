package com.polaris.tv;

public class HandshakeDeadlineTest {
    public static void main(String[] args) {
        HandshakeDeadline clock = new HandshakeDeadline();
        clock.begin(1);
        clock.begin(2);
        clock.finish(1);
        assert !clock.expire(1);
        assert clock.expire(2);
        assert !clock.expire(2);
        clock.begin(3);
        clock.finish(3); // authenticated pairing prompt; the user may take more than five seconds
        assert !clock.expire(3);
        assert HandshakeDeadline.requiresManualRetry(4401);
        assert HandshakeDeadline.requiresManualRetry(1002);
        assert !HandshakeDeadline.requiresManualRetry(1006);
    }
}
