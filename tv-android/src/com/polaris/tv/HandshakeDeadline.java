package com.polaris.tv;

/** One deadline per connection. An authenticated reply ends the network wait before user confirmation. */
final class HandshakeDeadline {
    private int waitingFor = -1;

    synchronized void begin(int generation) {
        waitingFor = generation;
    }

    synchronized void finish(int generation) {
        if (waitingFor == generation) waitingFor = -1;
    }

    synchronized boolean expire(int generation) {
        if (waitingFor != generation) return false;
        waitingFor = -1;
        return true;
    }

    static boolean requiresManualRetry(int closeCode) {
        return closeCode >= 4000 || closeCode == 1002 || closeCode == 1003 || closeCode == 1007
                || closeCode == 1008 || closeCode == 1009;
    }
}
