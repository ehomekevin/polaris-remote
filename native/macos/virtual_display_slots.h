// Identity slots, colour attributes and ownership records for Polaris virtual displays.
//
// Plain C++17 + POSIX on purpose (no CoreGraphics, no Objective-C): easyremote_input_addon.mm uses it for the real
// displays, and tests/native/virtual-display-slots-driver.cpp compiles the same code on any POSIX machine, so the
// contract suite checks the behaviour itself rather than the text of the addon.
#pragma once

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <set>
#include <string>
#include <vector>

#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

namespace polaris_vd {

// One constant vendor/product pair and a small serial (1..kSlotCount) identify a display. macOS keeps a display
// UUID, a ColorSync profile and a com.apple.colorsync.devices entry per identity for ever, so the set of identities
// has to stay small and be reused.
constexpr uint32_t kVendorId = 0x1337u;
constexpr uint32_t kProductId = 0x4461u;
constexpr uint32_t kSlotCount = 64;

// CIE 1931 xy chromaticities handed to CGVirtualDisplayDescriptor: sRGB / Rec.709 primaries with a D65 white point.
struct Chromaticity {
  double redX, redY;
  double greenX, greenY;
  double blueX, blueY;
  double whiteX, whiteY;
};
constexpr Chromaticity kSRGBD65 = { 0.6400, 0.3300, 0.3000, 0.6000, 0.1500, 0.0600, 0.3127, 0.3290 };

// Where the per-slot lease files live. POLARIS_VDISPLAY_SLOT_DIR overrides it (tests).
inline std::string slotLeaseDir() {
  const char* overrideDir = std::getenv("POLARIS_VDISPLAY_SLOT_DIR");
  if (overrideDir && overrideDir[0]) return overrideDir;
  const char* home = std::getenv("HOME");
  std::string base = (home && home[0]) ? home : "/tmp";
#ifdef __APPLE__
  return base + "/Library/Application Support/Polaris/virtual-display-slots";
#else
  return base + "/.polaris/virtual-display-slots";
#endif
}

inline bool makeDirs(const std::string& dir) {
  std::string cur;
  for (size_t i = 0; i <= dir.size(); i++) {
    if (i == dir.size() || dir[i] == '/') {
      if (!cur.empty()) {
        struct stat st;
        if (::stat(cur.c_str(), &st) == 0) {
          if (!S_ISDIR(st.st_mode)) return false;
        } else if (::mkdir(cur.c_str(), 0700) != 0 && errno != EEXIST) {
          return false;
        }
      }
    }
    if (i < dir.size()) cur.push_back(dir[i]);
  }
  struct stat st;
  return ::stat(dir.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
}

// A held slot: an exclusive flock on the slot's file. The kernel drops it when the descriptor is closed or the
// process ends in any way (exit, crash, SIGKILL), so a dead holder never keeps a slot.
struct SlotLease {
  uint32_t serial = 0;
  int fd = -1;
  bool held() const { return serial != 0 && fd >= 0; }
};

inline void releaseSlot(SlotLease& lease) {
  if (lease.fd >= 0) {
    ::flock(lease.fd, LOCK_UN);
    ::close(lease.fd);
  }
  lease.fd = -1;
  lease.serial = 0;
}

enum class SlotResult {
  Acquired,
  // Every slot is taken by a display that is online: nothing to wait for.
  NoFreeSlot,
  // No slot could be taken now, but at least one is only held by a peer that is between leasing it and showing
  // (or releasing) its display, or was lost to a peer in this very attempt: trying again can succeed.
  Contention,
  // The lease directory or its files cannot be used at all.
  LeaseUnavailable,
};

inline const char* slotResultName(SlotResult r) {
  switch (r) {
    case SlotResult::Acquired: return "acquired";
    case SlotResult::NoFreeSlot: return "no_free_slot";
    case SlotResult::Contention: return "slot_contention";
    case SlotResult::LeaseUnavailable: return "slot_lease_unavailable";
  }
  return "unknown";
}

struct SlotAcquire {
  SlotResult result = SlotResult::NoFreeSlot;
  SlotLease lease;  // held only when result == Acquired; serial stays 0 otherwise (there is no default slot)
};

// Takes the lowest slot that is neither online, nor in `lost`, nor leased by anyone else (another process, or another
// display of this process). `onlineSerials`: serials of the Polaris-identity displays the window server reports, which
// also covers holders that do not take leases (older builds). `lost`: slots this caller leased but then lost to such
// a holder when it tried to create the display.
inline SlotAcquire acquireSlot(const std::string& dir, const std::set<uint32_t>& onlineSerials,
                               const std::set<uint32_t>& lost = {}) {
  SlotAcquire out;
  if (!makeDirs(dir)) {
    out.result = SlotResult::LeaseUnavailable;
    return out;
  }
  uint32_t unusable = 0;
  bool transient = !lost.empty();
  for (uint32_t cand = 1; cand <= kSlotCount; cand++) {
    if (lost.count(cand)) continue;
    if (onlineSerials.count(cand)) continue;
    char name[32];
    std::snprintf(name, sizeof(name), "/slot-%02u.lock", cand);
    const std::string file = dir + name;
    int fd = ::open(file.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd < 0) {
      unusable++;
      continue;
    }
    if (::flock(fd, LOCK_EX | LOCK_NB) != 0) {
      const bool busy = (errno == EWOULDBLOCK || errno == EAGAIN);
      ::close(fd);
      if (busy) transient = true;
      else unusable++;
      continue;
    }
    // Diagnostics only (who holds the slot); the lock is what counts.
    char pidText[32];
    int len = std::snprintf(pidText, sizeof(pidText), "%ld\n", static_cast<long>(::getpid()));
    if (::ftruncate(fd, 0) == 0 && len > 0) {
      ssize_t ignored = ::write(fd, pidText, static_cast<size_t>(len));
      (void)ignored;
    }
    out.result = SlotResult::Acquired;
    out.lease.serial = cand;
    out.lease.fd = fd;
    return out;
  }
  if (transient) out.result = SlotResult::Contention;
  else if (unusable > 0) out.result = SlotResult::LeaseUnavailable;
  else out.result = SlotResult::NoFreeSlot;
  return out;
}

// Who owns which display. Not thread-safe: the addon touches it only on its serial display queue.
//
// `generation` is unique per registration. A termination callback carries the generation it was created with, so a
// late callback for a display id that has since been registered again (ids are reused by the window server) cannot
// remove the newer display. `owner` is the N-API environment that created the display: an environment that exits
// releases its own displays and nobody else's.
class DisplayRegistry {
 public:
  struct Record {
    uint32_t displayId = 0;
    uint64_t generation = 0;
    const void* owner = nullptr;
    SlotLease lease;
  };

  uint64_t nextGeneration() { return ++lastGeneration_; }

  void add(uint32_t displayId, uint64_t generation, const void* owner, SlotLease lease) {
    remove(displayId);
    Record r;
    r.displayId = displayId;
    r.generation = generation;
    r.owner = owner;
    r.lease = lease;
    records_[displayId] = r;
  }

  // Forgets the display and gives its slot back. False when it is not registered.
  bool remove(uint32_t displayId) {
    auto it = records_.find(displayId);
    if (it == records_.end()) return false;
    pendingReclaimGenerations_.erase(it->second.generation);
    releaseSlot(it->second.lease);
    records_.erase(it);
    return true;
  }

  // The display currently registered under `generation`, or 0.
  uint32_t displayForGeneration(uint64_t generation) const {
    for (const auto& kv : records_) {
      if (kv.second.generation == generation) return kv.first;
    }
    return 0;
  }

  std::vector<uint32_t> displaysOwnedBy(const void* owner) const {
    std::vector<uint32_t> out;
    for (const auto& kv : records_) {
      if (kv.second.owner == owner) out.push_back(kv.first);
    }
    return out;
  }

  std::vector<uint32_t> allDisplays() const {
    std::vector<uint32_t> out;
    for (const auto& kv : records_) out.push_back(kv.first);
    return out;
  }

  // Displays eligible for an explicit remove command from `owner`:
  // - removeAll: every display owned by `owner` (or all displays when owner is null).
  // - single id: `{ displayId }` when registered and either owned by `owner`, unowned (pending host reclaim after
  //   its env exited), or owner is null; empty when owned by a different live env.
  std::vector<uint32_t> removalTargets(uint32_t displayId, bool removeAll, const void* owner) const {
    if (removeAll) {
      return owner ? displaysOwnedBy(owner) : allDisplays();
    }
    const Record* rec = find(displayId);
    if (!rec) return {};
    if (owner && rec->owner != nullptr && rec->owner != owner) return {};
    return { displayId };
  }

  // Transfers a kept display from an exited env to the host's pending-reclaim set, tracked by its original
  // generation so a later successful mirror restore from any surviving env releases it safely.
  bool markPendingReclaim(uint32_t displayId) {
    auto it = records_.find(displayId);
    if (it == records_.end()) return false;
    it->second.owner = nullptr;
    pendingReclaimGenerations_.insert(it->second.generation);
    return true;
  }

  size_t pendingReclaimCount() const { return pendingReclaimGenerations_.size(); }

  // Releases every display in the pending-reclaim set by its original registration generation.
  template <typename ForgetFn>
  std::vector<uint32_t> reclaimPending(ForgetFn&& forgetFn) {
    std::vector<uint32_t> reclaimed;
    std::vector<uint64_t> gens(pendingReclaimGenerations_.begin(), pendingReclaimGenerations_.end());
    pendingReclaimGenerations_.clear();
    for (uint64_t gen : gens) {
      uint32_t did = displayForGeneration(gen);
      if (did != 0) {
        forgetFn(did);
        reclaimed.push_back(did);
      }
    }
    return reclaimed;
  }

  const Record* find(uint32_t displayId) const {
    auto it = records_.find(displayId);
    return it == records_.end() ? nullptr : &it->second;
  }

  size_t size() const { return records_.size(); }

 private:
  std::map<uint32_t, Record> records_;
  std::set<uint64_t> pendingReclaimGenerations_;
  uint64_t lastGeneration_ = 0;
};

// Result of calling a Node-API threadsafe function from a worker thread.
enum class TsfnCallOutcome {
  Ok,
  Closing,
  OtherError,
};

// Completes one worker->JS threadsafe-function delivery under Node-API rules:
// once `callFn` reports `Closing` (`napi_closing`), this thread must NEVER touch the handle again
// (calling `releaseFn` afterwards is use-after-closing). Drop the undelivered payload, clear `handle`, and return.
template <typename Handle, typename CallFn, typename ReleaseFn, typename DropFn>
inline bool completeTsfnDelivery(Handle& handle, CallFn&& callFn, ReleaseFn&& releaseFn, DropFn&& dropFn) {
  if (!handle) return false;
  TsfnCallOutcome outcome = callFn(handle);
  if (outcome == TsfnCallOutcome::Closing) {
    dropFn();
    handle = nullptr;
    return false;
  }
  if (outcome != TsfnCallOutcome::Ok) {
    dropFn();
  }
  releaseFn(handle);
  handle = nullptr;
  return outcome == TsfnCallOutcome::Ok;
}

// Restores mirrored topology through `restoreFn` and, once confirmed, reclaims any displays kept behind by
// exited envs (matched strictly by their original registration generation).
template <typename RestoreFn, typename ForgetFn>
inline bool restoreMirrorAndReclaim(DisplayRegistry& registry, RestoreFn&& restoreFn, ForgetFn&& forgetFn) {
  if (!restoreFn()) return false;
  registry.reclaimPending(forgetFn);
  return true;
}

enum class MirrorSwitchResult {
  Ok,
  RestoreFailed,
  MirrorFailed,
};

// Switches mirror primary from `currentMaster` (when non-zero and != nextMaster) to `nextMaster`:
// restores the previous topology first via `restoreFn`; on failure keeps `currentMaster` intact and aborts the
// switch. On restore success, reclaims any pending-reclaim displays from exited envs before mirroring `nextMaster`.
template <typename RestoreFn, typename MirrorFn, typename ForgetFn>
inline MirrorSwitchResult switchMirrorPrimary(DisplayRegistry& registry, uint32_t currentMaster, uint32_t nextMaster,
                                              RestoreFn&& restoreFn, MirrorFn&& mirrorFn, ForgetFn&& forgetFn) {
  if (currentMaster != 0 && currentMaster != nextMaster) {
    if (!restoreMirrorAndReclaim(registry, restoreFn, forgetFn)) {
      return MirrorSwitchResult::RestoreFailed;
    }
  }
  if (!mirrorFn(nextMaster)) {
    return MirrorSwitchResult::MirrorFailed;
  }
  return MirrorSwitchResult::Ok;
}

// System-terminated display (WindowServer already ended it): attempt topology restore if it was the mirror master
// (the restore callback keeps mirror records intact on failure so the live host can retry), reclaim pending displays
// if restore succeeded, and always forget the terminated display and release its slot lease.
template <typename RestoreFn, typename ForgetFn>
inline bool onDisplayTerminated(DisplayRegistry& registry, uint64_t generation, uint32_t mirrorMaster,
                                RestoreFn&& restoreFn, ForgetFn&& forgetFn) {
  uint32_t did = registry.displayForGeneration(generation);
  if (did == 0) return true;
  bool restored = true;
  if (mirrorMaster == did) {
    restored = restoreMirrorAndReclaim(registry, restoreFn, forgetFn);
  }
  forgetFn(did);
  return restored;
}

// Exiting N-API environment releasing its live displays: non-master displays are released immediately, while a
// mirror-master display whose topology restore fails is moved to the host's pending-reclaim set (keeping its lease
// and mirror record) so any surviving env driving a later restore reclaims it by its original generation.
template <typename RestoreFn, typename ForgetFn>
inline bool onOwnerRelease(DisplayRegistry& registry, const void* owner, uint32_t mirrorMaster,
                           RestoreFn&& restoreFn, ForgetFn&& forgetFn) {
  std::vector<uint32_t> owned = registry.displaysOwnedBy(owner);
  if (owned.empty()) return true;
  bool allRestored = true;
  for (uint32_t did : owned) {
    if (mirrorMaster == did) {
      if (!restoreMirrorAndReclaim(registry, restoreFn, forgetFn)) {
        registry.markPendingReclaim(did);
        allRestored = false;
        continue;
      }
    }
    forgetFn(did);
  }
  return allRestored;
}

}  // namespace polaris_vd
