// Test driver for native/macos/virtual_display_slots.h (built and run by tests/exit-cleanup.test.mjs).
//
// It runs the code the macOS addon uses for display identity slots, colour attributes and ownership, as separate
// processes where the behaviour is about processes. No display is created.
//
//   chroma                         print the chromaticities given to the display descriptor
//   apply <dir> <online-csv>       print "ready", wait for a line on stdin, take a slot, print the result, then hold
//                                  the slot until stdin closes
//   hold-all <dir>                 take all slots, print "ready", hold them until stdin closes (or the process dies)
//   registry <dir>                 run the ownership scenario and print what was observed
#include "../../native/macos/virtual_display_slots.h"

#include <cstring>
#include <iostream>
#include <sstream>

using namespace polaris_vd;

static std::set<uint32_t> parseCsv(const std::string& text) {
  std::set<uint32_t> out;
  std::stringstream ss(text);
  std::string item;
  while (std::getline(ss, item, ',')) {
    if (item.empty()) continue;
    size_t dash = item.find('-');
    if (dash == std::string::npos) {
      out.insert(static_cast<uint32_t>(std::stoul(item)));
    } else {
      uint32_t from = static_cast<uint32_t>(std::stoul(item.substr(0, dash)));
      uint32_t to = static_cast<uint32_t>(std::stoul(item.substr(dash + 1)));
      for (uint32_t v = from; v <= to; v++) out.insert(v);
    }
  }
  return out;
}

static void waitForLine() {
  std::string line;
  std::getline(std::cin, line);
}

static void waitForEof() {
  std::string line;
  while (std::getline(std::cin, line)) {
  }
}

static std::string list(const std::vector<uint32_t>& ids) {
  std::string out = "[";
  for (size_t i = 0; i < ids.size(); i++) out += (i ? "," : "") + std::to_string(ids[i]);
  return out + "]";
}

int main(int argc, char** argv) {
  const std::string mode = argc > 1 ? argv[1] : "";
  std::cout.precision(10);

  if (mode == "chroma") {
    const Chromaticity& c = kSRGBD65;
    std::cout << "{\"vendorId\":" << kVendorId << ",\"productId\":" << kProductId << ",\"slotCount\":" << kSlotCount
              << ",\"red\":[" << c.redX << "," << c.redY << "],\"green\":[" << c.greenX << "," << c.greenY
              << "],\"blue\":[" << c.blueX << "," << c.blueY << "],\"white\":[" << c.whiteX << "," << c.whiteY
              << "]}" << std::endl;
    return 0;
  }

  if (mode == "apply" && argc >= 3) {
    const std::set<uint32_t> online = parseCsv(argc > 3 ? argv[3] : "");
    std::cout << "ready" << std::endl;
    waitForLine();
    SlotAcquire got = acquireSlot(argv[2], online);
    std::cout << "{\"result\":\"" << slotResultName(got.result) << "\",\"serial\":" << got.lease.serial << "}" << std::endl;
    waitForEof();
    releaseSlot(got.lease);
    return 0;
  }

  if (mode == "hold-all" && argc >= 3) {
    std::vector<SlotLease> leases;
    for (uint32_t i = 0; i < kSlotCount; i++) {
      SlotAcquire got = acquireSlot(argv[2], {});
      if (got.result != SlotResult::Acquired) {
        std::cout << "{\"error\":\"" << slotResultName(got.result) << "\",\"held\":" << leases.size() << "}" << std::endl;
        return 1;
      }
      leases.push_back(got.lease);
    }
    std::cout << "ready" << std::endl;
    waitForEof();
    return 0;
  }

  if (mode == "registry" && argc >= 3) {
    const std::string dir = argv[2];
    int envA = 0, envB = 0;  // stand-ins for two N-API environments
    DisplayRegistry reg;

    // Two environments create one display each.
    const uint64_t genA = reg.nextGeneration();
    SlotAcquire a = acquireSlot(dir, {});
    reg.add(101, genA, &envA, a.lease);
    const uint64_t genB = reg.nextGeneration();
    SlotAcquire b = acquireSlot(dir, {});
    reg.add(202, genB, &envB, b.lease);
    std::cout << "{\"serialA\":" << a.lease.serial << ",\"serialB\":" << b.lease.serial;

    // Explicit removal owner filtering: envB cannot remove envA's display by id, and envB's "remove all" only
    // targets envB's display, leaving envA's display intact.
    std::cout << ",\"envBRemoveAIdTargets\":" << list(reg.removalTargets(101, false, &envB));
    std::cout << ",\"envBRemoveAllTargets\":" << list(reg.removalTargets(0, true, &envB));
    std::cout << ",\"envARemoveAIdTargets\":" << list(reg.removalTargets(101, false, &envA));

    // Environment B runs explicit "remove all": only its display goes, and its slot is free for the next applicant.
    for (uint32_t did : reg.removalTargets(0, true, &envB)) reg.remove(did);
    std::cout << ",\"afterEnvBExit\":" << list(reg.allDisplays());
    std::cout << ",\"envAStillOwns\":" << list(reg.displaysOwnedBy(&envA));
    SlotAcquire reuse = acquireSlot(dir, {});
    std::cout << ",\"serialAfterEnvBExit\":" << reuse.lease.serial;

    // The window server hands display id 202 to a new display of environment A. The old display's termination
    // callback (generation genB) arrives late: it must not remove the new registration.
    const uint64_t genC = reg.nextGeneration();
    reg.add(202, genC, &envA, reuse.lease);
    std::cout << ",\"staleTerminationTarget\":" << reg.displayForGeneration(genB);
    std::cout << ",\"ownerOf202IsEnvA\":" << (reg.find(202) && reg.find(202)->owner == &envA ? "true" : "false");

    // The current registration's own termination callback does remove it, and frees its slot.
    const uint32_t ended = reg.displayForGeneration(genC);
    if (ended) reg.remove(ended);
    std::cout << ",\"currentTerminationTarget\":" << ended << ",\"afterTermination\":" << list(reg.allDisplays());
    SlotAcquire afterTermination = acquireSlot(dir, {});
    std::cout << ",\"serialAfterTermination\":" << afterTermination.lease.serial;
    releaseSlot(afterTermination.lease);

    // While environment A's display holds slot 1, nobody gets it, whatever the online list says.
    SlotAcquire whileHeld = acquireSlot(dir, {});
    std::cout << ",\"serialWhileAHolds\":" << whileHeld.lease.serial;
    releaseSlot(whileHeld.lease);
    std::cout << ",\"generationsDistinct\":" << (genA != genB && genB != genC && genA != genC ? "true" : "false");
    std::cout << "}" << std::endl;
    return 0;
  }

  if (mode == "tsfn") {
    auto runCase = [](TsfnCallOutcome outcome) {
      int dummy = 1;
      int* handle = &dummy;
      int releaseCount = 0;
      int dropCount = 0;
      bool delivered = completeTsfnDelivery(
          handle,
          [outcome](int*) { return outcome; },
          [&](int*) { releaseCount++; },
          [&]() { dropCount++; });
      std::ostringstream os;
      os << "{\"delivered\":" << (delivered ? "true" : "false")
         << ",\"releaseCount\":" << releaseCount
         << ",\"dropCount\":" << dropCount
         << ",\"handleCleared\":" << (handle == nullptr ? "true" : "false") << "}";
      return os.str();
    };
    std::cout << "{\"ok\":" << runCase(TsfnCallOutcome::Ok)
              << ",\"closing\":" << runCase(TsfnCallOutcome::Closing)
              << ",\"otherError\":" << runCase(TsfnCallOutcome::OtherError)
              << "}" << std::endl;
    return 0;
  }

  if (mode == "restore-failure" && argc >= 3) {
    const std::string dir = argv[2];
    int envA = 0, envB = 0;
    DisplayRegistry reg;

    // envA owns 101 (slot 1); envB owns 201 (slot 2, mirror master) and 202 (slot 3, non-master).
    SlotAcquire s1 = acquireSlot(dir, {});
    reg.add(101, reg.nextGeneration(), &envA, s1.lease);
    SlotAcquire s2 = acquireSlot(dir, {});
    reg.add(201, reg.nextGeneration(), &envB, s2.lease);
    SlotAcquire s3 = acquireSlot(dir, {});
    reg.add(202, reg.nextGeneration(), &envB, s3.lease);

    uint32_t mirrorMaster = 201;
    std::vector<uint32_t> mirrored = { 1, 2 };
    bool restoreShouldSucceed = false;
    int restoreAttempts = 0;
    auto tryRestore = [&]() {
      restoreAttempts++;
      if (!restoreShouldSucceed) return false;
      mirrored.clear();
      mirrorMaster = 0;
      return true;
    };

    // 1) envB exits while mirror restore fails: non-master 202 is released (freeing slot 3),
    //    while mirror master 201 is moved to the host's pending-reclaim set (keeping its slot lease + mirror record).
    bool firstOk = onOwnerRelease(reg, &envB, mirrorMaster, tryRestore, [&](uint32_t did) { reg.remove(did); });
    std::vector<uint32_t> displaysAfterFail = reg.allDisplays();
    uint32_t masterAfterFail = mirrorMaster;
    size_t mirroredCountAfterFail = mirrored.size();
    size_t pendingAfterFail = reg.pendingReclaimCount();
    bool keptOwnerCleared = (reg.find(201) && reg.find(201)->owner == nullptr);
    SlotAcquire probeWhileKept = acquireSlot(dir, {});
    uint32_t slotWhileMasterKept = probeWhileKept.lease.serial;  // must be 3 (202 freed), NOT 2 (201 still held)
    releaseSlot(probeWhileKept.lease);

    // 2) Surviving envA attempts to switch mirror primary from 201 (exited envB's kept display) to 101 while
    //    restore still fails: switch must abort, keeping 201's mirror record and pending-reclaim entry intact.
    bool mirrorCalled = false;
    MirrorSwitchResult switchFail = switchMirrorPrimary(
        reg, mirrorMaster, 101, tryRestore,
        [&](uint32_t) {
          mirrorCalled = true;
          return true;
        },
        [&](uint32_t did) { reg.remove(did); });
    uint32_t masterAfterFailedSwitch = mirrorMaster;
    size_t mirroredAfterFailedSwitch = mirrored.size();
    bool kept201StillPresentAfterFailedSwitch = (reg.find(201) != nullptr);

    // 3) Surviving envA drives restore once WindowServer accepts the config (never touching exited envB again):
    //    restore succeeds -> mirror record clears AND exited envB's kept display 201 is reclaimed by its original
    //    generation, freeing slot 2 so a new applicant can take slot 2 again.
    restoreShouldSucceed = true;
    bool survivingEnvRestoreOk = restoreMirrorAndReclaim(reg, tryRestore, [&](uint32_t did) { reg.remove(did); });
    std::vector<uint32_t> displaysAfterRetry = reg.allDisplays();
    uint32_t masterAfterRetry = mirrorMaster;
    size_t pendingAfterRetry = reg.pendingReclaimCount();
    SlotAcquire probeAfterRetry = acquireSlot(dir, {});
    uint32_t slotAfterRetry = probeAfterRetry.lease.serial;  // must be 2 now
    releaseSlot(probeAfterRetry.lease);

    // 4) Switching mirror primary A (101) -> B (302) while restore fails, then succeeding on retry:
    SlotAcquire sB = acquireSlot(dir, {});
    reg.add(302, reg.nextGeneration(), &envA, sB.lease);
    mirrorMaster = 101;
    mirrored = { 1, 2 };
    restoreShouldSucceed = false;
    bool mirrorBCalledOnFail = false;
    MirrorSwitchResult switchAToBFail = switchMirrorPrimary(
        reg, mirrorMaster, 302, tryRestore,
        [&](uint32_t) {
          mirrorBCalledOnFail = true;
          return true;
        },
        [&](uint32_t did) { reg.remove(did); });
    uint32_t masterAfterAToBFail = mirrorMaster;
    size_t mirroredAfterAToBFail = mirrored.size();
    restoreShouldSucceed = true;
    MirrorSwitchResult switchAToBOk = switchMirrorPrimary(
        reg, mirrorMaster, 302, tryRestore,
        [&](uint32_t next) {
          mirrorMaster = next;
          mirrored = { 1, 2 };
          return true;
        },
        [&](uint32_t did) { reg.remove(did); });
    uint32_t masterAfterAToBOk = mirrorMaster;
    reg.remove(302);
    mirrorMaster = 0;
    mirrored.clear();

    // 5) System-terminated mirror master when restore fails: the dead display + slot lease are released,
    //    while the mirror record stays intact so the live host can retry restore afterwards.
    SlotAcquire s4 = acquireSlot(dir, {});
    uint64_t gen301 = reg.nextGeneration();
    reg.add(301, gen301, &envA, s4.lease);
    mirrorMaster = 301;
    mirrored = { 1 };
    restoreShouldSucceed = false;
    bool termRestoredFirst = onDisplayTerminated(reg, gen301, mirrorMaster, tryRestore, [&](uint32_t did) { reg.remove(did); });
    bool deadDisplayForgotten = (reg.find(301) == nullptr);
    uint32_t masterKeptAfterTermFail = mirrorMaster;
    size_t mirroredKeptAfterTermFail = mirrored.size();
    SlotAcquire probeAfterDeadTerm = acquireSlot(dir, {});
    uint32_t slotAfterDeadTerm = probeAfterDeadTerm.lease.serial;  // must be 2 (301's slot freed)
    releaseSlot(probeAfterDeadTerm.lease);
    restoreShouldSucceed = true;
    bool termRetryRestored = restoreMirrorAndReclaim(reg, tryRestore, [&](uint32_t did) { reg.remove(did); });

    std::cout << "{\"firstOk\":" << (firstOk ? "true" : "false")
              << ",\"displaysAfterFail\":" << list(displaysAfterFail)
              << ",\"masterAfterFail\":" << masterAfterFail
              << ",\"mirroredCountAfterFail\":" << mirroredCountAfterFail
              << ",\"pendingAfterFail\":" << pendingAfterFail
              << ",\"keptOwnerCleared\":" << (keptOwnerCleared ? "true" : "false")
              << ",\"slotWhileMasterKept\":" << slotWhileMasterKept
              << ",\"switchFailResult\":" << (switchFail == MirrorSwitchResult::RestoreFailed ? "\"restore_failed\"" : "\"other\"")
              << ",\"mirrorCalledOnFail\":" << (mirrorCalled ? "true" : "false")
              << ",\"masterAfterFailedSwitch\":" << masterAfterFailedSwitch
              << ",\"mirroredAfterFailedSwitch\":" << mirroredAfterFailedSwitch
              << ",\"kept201StillPresentAfterFailedSwitch\":" << (kept201StillPresentAfterFailedSwitch ? "true" : "false")
              << ",\"survivingEnvRestoreOk\":" << (survivingEnvRestoreOk ? "true" : "false")
              << ",\"displaysAfterRetry\":" << list(displaysAfterRetry)
              << ",\"masterAfterRetry\":" << masterAfterRetry
              << ",\"pendingAfterRetry\":" << pendingAfterRetry
              << ",\"slotAfterRetry\":" << slotAfterRetry
              << ",\"switchAToBFail\":" << (switchAToBFail == MirrorSwitchResult::RestoreFailed ? "\"restore_failed\"" : "\"other\"")
              << ",\"mirrorBCalledOnFail\":" << (mirrorBCalledOnFail ? "true" : "false")
              << ",\"masterAfterAToBFail\":" << masterAfterAToBFail
              << ",\"mirroredAfterAToBFail\":" << mirroredAfterAToBFail
              << ",\"switchAToBOk\":" << (switchAToBOk == MirrorSwitchResult::Ok ? "\"ok\"" : "\"other\"")
              << ",\"masterAfterAToBOk\":" << masterAfterAToBOk
              << ",\"termRestoredFirst\":" << (termRestoredFirst ? "true" : "false")
              << ",\"deadDisplayForgotten\":" << (deadDisplayForgotten ? "true" : "false")
              << ",\"masterKeptAfterTermFail\":" << masterKeptAfterTermFail
              << ",\"mirroredKeptAfterTermFail\":" << mirroredKeptAfterTermFail
              << ",\"slotAfterDeadTerm\":" << slotAfterDeadTerm
              << ",\"termRetryRestored\":" << (termRetryRestored ? "true" : "false")
              << ",\"masterAfterTermRetry\":" << mirrorMaster
              << ",\"restoreAttempts\":" << restoreAttempts
              << "}" << std::endl;
    return 0;
  }

  std::cerr << "usage: driver chroma | apply <dir> [online] | hold-all <dir> | registry <dir> | tsfn | restore-failure <dir>" << std::endl;
  return 2;
}
