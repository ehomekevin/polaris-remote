#define NAPI_VERSION 8
#include <node_api.h>
#import <Foundation/Foundation.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>
#import <IOKit/IOKitLib.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <objc/message.h>
#import <objc/runtime.h>

#include <cmath>
#include <string>
#include <unordered_map>
#include <vector>

static NSMutableDictionary<NSNumber*, id>* gVirtualDisplays = nil;
// The virtual display the rest of the desktop currently mirrors (0 = none) and the displays mirroring it.
static CGDirectDisplayID gMirrorMaster = 0;
static std::vector<CGDirectDisplayID> gMirroredDisplays;

// CGVirtualDisplay* is private SPI. Declaring its selectors lets ARC see the init family: an initializer consumes the
// receiver and may return nil after freeing it. Calling them through a cast objc_msgSend hid that from ARC, which then
// released the already-freed receiver whenever creation failed (SIGSEGV in objc_release).
@interface NSObject (PolarisCGVirtualDisplaySPI)
- (instancetype)initWithDescriptor:(id)descriptor;
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
- (BOOL)applySettings:(id)settings;
@end
static double gLastMouseX = -1.0;
static double gLastMouseY = -1.0;
static uint32_t gPressedButtonsMask = 0;

static uint32_t buttonBitForName(NSString* btnStr) {
  if ([btnStr isEqualToString:@"right"]) return 1u << 1;
  if ([btnStr isEqualToString:@"middle"]) return 1u << 2;
  if ([btnStr isEqualToString:@"back"]) return 1u << 3;
  if ([btnStr isEqualToString:@"forward"]) return 1u << 4;
  return 1u << 0;
}

static void releaseAllMouseButtonsNative(CGPoint pt) {
  if (gPressedButtonsMask == 0) return;
  struct BtnSpec { uint32_t bit; CGEventType upType; CGMouseButton btn; int64_t btnNum; };
  const BtnSpec specs[] = {
    { 1u << 0, kCGEventLeftMouseUp, kCGMouseButtonLeft, -1 },
    { 1u << 1, kCGEventRightMouseUp, kCGMouseButtonRight, -1 },
    { 1u << 2, kCGEventOtherMouseUp, kCGMouseButtonCenter, 2 },
    { 1u << 3, kCGEventOtherMouseUp, static_cast<CGMouseButton>(3), 3 },
    { 1u << 4, kCGEventOtherMouseUp, static_cast<CGMouseButton>(4), 4 },
  };
  for (const auto& s : specs) {
    if ((gPressedButtonsMask & s.bit) == 0) continue;
    CGEventRef ev = CGEventCreateMouseEvent(nullptr, s.upType, pt, s.btn);
    if (ev) {
      if (s.btnNum >= 0) CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, s.btnNum);
      CGEventPost(kCGHIDEventTap, ev);
      CFRelease(ev);
    }
  }
  gPressedButtonsMask = 0;
}

static NSString* readHardwareUUID() {
  io_service_t platformExpert = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"));
  if (!platformExpert) return @"";
  CFTypeRef uuidRef = IORegistryEntryCreateCFProperty(platformExpert, CFSTR(kIOPlatformUUIDKey), kCFAllocatorDefault, 0);
  IOObjectRelease(platformExpert);
  if (!uuidRef) return @"";
  NSString* uuid = CFBridgingRelease(uuidRef);
  return [uuid isKindOfClass:[NSString class]] ? uuid : @"";
}

static AudioDeviceID getDefaultOutputAudioDevice() {
  AudioObjectPropertyAddress addr = {
    kAudioHardwarePropertyDefaultOutputDevice,
    kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain
  };
  AudioDeviceID dev = kAudioObjectUnknown;
  UInt32 size = sizeof(dev);
  OSStatus err = AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, nullptr, &size, &dev);
  return (err == noErr) ? dev : kAudioObjectUnknown;
}

static BOOL getDeviceMuteState(AudioDeviceID dev, BOOL* outMuted) {
  if (dev == kAudioObjectUnknown) return NO;
  AudioObjectPropertyAddress addr = {
    kAudioDevicePropertyMute,
    kAudioDevicePropertyScopeOutput,
    kAudioObjectPropertyElementMain
  };
  if (!AudioObjectHasProperty(dev, &addr)) return NO;
  UInt32 muted = 0;
  UInt32 size = sizeof(muted);
  if (AudioObjectGetPropertyData(dev, &addr, 0, nullptr, &size, &muted) != noErr) return NO;
  if (outMuted) *outMuted = (muted != 0);
  return YES;
}

static BOOL setDeviceMuteState(AudioDeviceID dev, BOOL muted) {
  if (dev == kAudioObjectUnknown) return NO;
  AudioObjectPropertyAddress addr = {
    kAudioDevicePropertyMute,
    kAudioDevicePropertyScopeOutput,
    kAudioObjectPropertyElementMain
  };
  if (!AudioObjectHasProperty(dev, &addr)) return NO;
  Boolean settable = false;
  AudioObjectIsPropertySettable(dev, &addr, &settable);
  if (!settable) return NO;
  UInt32 val = muted ? 1 : 0;
  return AudioObjectSetPropertyData(dev, &addr, 0, nullptr, sizeof(val), &val) == noErr;
}

static void initVirtualDisplayStore() {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    gVirtualDisplays = [NSMutableDictionary dictionary];
  });
}

// Points every other display at `master` (on=true) or back to itself. Only displays this call mirrored are undone.
static CGError configureMirrorsOfVirtualDisplay(CGDirectDisplayID master, bool on, std::vector<CGDirectDisplayID>* changed) {
  std::vector<CGDirectDisplayID> targets;
  if (on) {
    uint32_t n = 0;
    CGGetOnlineDisplayList(0, nullptr, &n);
    std::vector<CGDirectDisplayID> online(n);
    if (n > 0) CGGetOnlineDisplayList(n, online.data(), &n);
    for (uint32_t i = 0; i < n; i++) {
      CGDirectDisplayID d = online[i];
      if (d == master) continue;
      // Leave other virtual displays alone (second-screen displays, another Polaris instance's display).
      if (CGDisplayVendorNumber(d) == 0x1337u || (gVirtualDisplays && gVirtualDisplays[@(d)])) continue;
      targets.push_back(d);
    }
  } else {
    targets = gMirroredDisplays;
  }
  if (targets.empty()) {
    if (changed) changed->clear();
    return kCGErrorSuccess;
  }
  CGDisplayConfigRef cfg = nullptr;
  CGError err = CGBeginDisplayConfiguration(&cfg);
  if (err != kCGErrorSuccess) return err;
  for (CGDirectDisplayID d : targets) {
    CGConfigureDisplayMirrorOfDisplay(cfg, d, on ? master : kCGNullDirectDisplay);
  }
  err = CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
  if (err == kCGErrorSuccess && changed) *changed = targets;
  return err;
}

static CGDirectDisplayID pickDisplayID(int displayIndex, uint32_t explicitDisplayId = 0) {
  uint32_t count = 0;
  CGGetActiveDisplayList(0, nullptr, &count);
  if (count == 0) return CGMainDisplayID();
  std::vector<CGDirectDisplayID> ids(count);
  CGGetActiveDisplayList(count, ids.data(), &count);
  if (explicitDisplayId > 0) {
    for (CGDirectDisplayID id : ids) {
      if (id == explicitDisplayId) return id;
    }
  }
  int idx = (displayIndex >= 0 && displayIndex < static_cast<int>(count)) ? displayIndex : 0;
  return ids[idx];
}

static NSArray* getDisplayList() {
  uint32_t count = 0;
  CGGetActiveDisplayList(0, nullptr, &count);
  NSMutableArray* arr = [NSMutableArray array];
  if (count == 0) return arr;
  std::vector<CGDirectDisplayID> ids(count);
  CGGetActiveDisplayList(count, ids.data(), &count);
  CGDirectDisplayID mainID = CGMainDisplayID();
  for (uint32_t i = 0; i < count; i++) {
    CGRect bounds = CGDisplayBounds(ids[i]);
    [arr addObject:@{
      @"id": @(static_cast<int>(ids[i])),
      @"width": @(static_cast<int>(bounds.size.width)),
      @"height": @(static_cast<int>(bounds.size.height)),
      @"x": @(static_cast<int>(bounds.origin.x)),
      @"y": @(static_cast<int>(bounds.origin.y)),
      @"primary": @(ids[i] == mainID)
    }];
  }
  return arr;
}

static CGPoint targetPoint(double nx, double ny, int displayIndex, uint32_t explicitDisplayId = 0) {
  CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
  CGRect bounds = CGDisplayBounds(did);
  double cx = std::min(1.0, std::max(0.0, nx));
  double cy = std::min(1.0, std::max(0.0, ny));
  double maxX = bounds.origin.x + std::max(0.0, bounds.size.width - 1.0);
  double maxY = bounds.origin.y + std::max(0.0, bounds.size.height - 1.0);
  double px = std::min(maxX, std::max(bounds.origin.x, bounds.origin.x + cx * bounds.size.width));
  double py = std::min(maxY, std::max(bounds.origin.y, bounds.origin.y + cy * bounds.size.height));
  return CGPointMake(px, py);
}

static CGPoint currentCursorInDisplay(int displayIndex, uint32_t explicitDisplayId, BOOL* outWasOutside) {
  CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
  CGRect bounds = CGDisplayBounds(did);
  CGEventRef probe = CGEventCreate(nullptr);
  CGPoint cur = probe ? CGEventGetLocation(probe) : CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
  if (probe) CFRelease(probe);
  BOOL inside = CGRectContainsPoint(bounds, cur);
  if (outWasOutside) *outWasOutside = !inside;
  if (!inside) {
    if (gLastMouseX >= 0.0 && gLastMouseY >= 0.0 &&
        CGRectContainsPoint(bounds, CGPointMake(gLastMouseX, gLastMouseY))) {
      cur = CGPointMake(gLastMouseX, gLastMouseY);
    } else {
      cur = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
    }
  }
  double cx = std::min(bounds.origin.x + bounds.size.width - 1.0, std::max(bounds.origin.x, cur.x));
  double cy = std::min(bounds.origin.y + bounds.size.height - 1.0, std::max(bounds.origin.y, cur.y));
  return CGPointMake(cx, cy);
}

static int keyCodeFromDOM(NSString* code) {
  static NSDictionary<NSString*, NSNumber*>* map = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    map = @{
      @"KeyA": @(0x00), @"KeyS": @(0x01), @"KeyD": @(0x02), @"KeyF": @(0x03), @"KeyH": @(0x04),
      @"KeyG": @(0x05), @"KeyZ": @(0x06), @"KeyX": @(0x07), @"KeyC": @(0x08), @"KeyV": @(0x09),
      @"KeyB": @(0x0B), @"KeyQ": @(0x0C), @"KeyW": @(0x0D), @"KeyE": @(0x0E), @"KeyR": @(0x0F),
      @"KeyY": @(0x10), @"KeyT": @(0x11), @"Digit1": @(0x12), @"Digit2": @(0x13), @"Digit3": @(0x14),
      @"Digit4": @(0x15), @"Digit6": @(0x16), @"Digit5": @(0x17), @"Equal": @(0x18), @"Digit9": @(0x19),
      @"Digit7": @(0x1A), @"Minus": @(0x1B), @"Digit8": @(0x1C), @"Digit0": @(0x1D), @"BracketRight": @(0x1E),
      @"KeyO": @(0x1F), @"KeyU": @(0x20), @"BracketLeft": @(0x21), @"KeyI": @(0x22), @"KeyP": @(0x23),
      @"Enter": @(0x24), @"KeyL": @(0x25), @"KeyJ": @(0x26), @"Quote": @(0x27), @"KeyK": @(0x28),
      @"Semicolon": @(0x29), @"Backslash": @(0x2A), @"Comma": @(0x2B), @"Slash": @(0x2C), @"KeyN": @(0x2D),
      @"KeyM": @(0x2E), @"Period": @(0x2F), @"Tab": @(0x30), @"Space": @(0x31), @"Backquote": @(0x32),
      @"Backspace": @(0x33), @"Escape": @(0x35),
      @"MetaLeft": @(0x37), @"MetaRight": @(0x36), @"ShiftLeft": @(0x38), @"CapsLock": @(0x39),
      @"AltLeft": @(0x3A), @"ControlLeft": @(0x3B), @"ShiftRight": @(0x3C), @"AltRight": @(0x3D),
      @"ControlRight": @(0x3E),
      @"F1": @(0x7A), @"F2": @(0x78), @"F3": @(0x63), @"F4": @(0x76), @"F5": @(0x60), @"F6": @(0x61),
      @"F7": @(0x62), @"F8": @(0x64), @"F9": @(0x65), @"F10": @(0x6D), @"F11": @(0x67), @"F12": @(0x6F),
      @"Delete": @(0x75), @"Home": @(0x73), @"End": @(0x77), @"PageUp": @(0x74), @"PageDown": @(0x79),
      @"ArrowLeft": @(0x7B), @"ArrowRight": @(0x7C), @"ArrowDown": @(0x7D), @"ArrowUp": @(0x7E),
      @"Numpad0": @(0x52), @"Numpad1": @(0x53), @"Numpad2": @(0x54), @"Numpad3": @(0x55),
      @"Numpad4": @(0x56), @"Numpad5": @(0x57), @"Numpad6": @(0x58), @"Numpad7": @(0x59),
      @"Numpad8": @(0x5B), @"Numpad9": @(0x5C), @"NumpadDecimal": @(0x41), @"NumpadEnter": @(0x4C),
      @"NumpadAdd": @(0x45), @"NumpadSubtract": @(0x4E), @"NumpadMultiply": @(0x43),
      @"NumpadDivide": @(0x4B), @"IntlBackslash": @(0x0A)
    };
  });
  NSNumber* num = map[code];
  return num ? [num intValue] : -1;
}

static CGEventFlags flagsFromArray(NSArray* mods) {
  CGEventFlags flags = 0;
  for (id item in mods) {
    if (![item isKindOfClass:[NSString class]]) continue;
    NSString* m = [(NSString*)item lowercaseString];
    if ([m isEqualToString:@"meta"] || [m isEqualToString:@"command"] || [m isEqualToString:@"cmd"]) {
      flags |= kCGEventFlagMaskCommand;
    } else if ([m isEqualToString:@"shift"]) {
      flags |= kCGEventFlagMaskShift;
    } else if ([m isEqualToString:@"ctrl"] || [m isEqualToString:@"control"]) {
      flags |= kCGEventFlagMaskControl;
    } else if ([m isEqualToString:@"alt"] || [m isEqualToString:@"option"]) {
      flags |= kCGEventFlagMaskAlternate;
    }
  }
  return flags;
}

static id buildVirtualDisplaySettings(int w, int h, double rr, BOOL hiDPI, NSArray* extraModes) {
  Class modeCls = NSClassFromString(@"CGVirtualDisplayMode");
  Class settingsCls = NSClassFromString(@"CGVirtualDisplaySettings");
  if (!modeCls || !settingsCls) return nil;
  // Keep hiDPI enabled on standard desktop displays so macOS System Settings -> Displays exposes
  // real Retina scaling options (Larger Text / Default / 2K HiDPI / More Space / Native 4K) just like a physical monitor.
  BOOL enableHiDPI = hiDPI || (std::max(w, h) >= 1920);
  NSMutableArray* modeSpecs = [NSMutableArray array];
  NSMutableSet* seenKeys = [NSMutableSet set];
  auto addMode = [&](int mw, int mh) {
    mw = std::min(3840, std::max(480, mw)) & ~1;
    mh = std::min(3840, std::max(480, mh)) & ~1;
    if (mw <= 0 || mh <= 0) return;
    NSString* k = [NSString stringWithFormat:@"%dx%d", mw, mh];
    if ([seenKeys containsObject:k]) return;
    [seenKeys addObject:k];
    [modeSpecs addObject:@[@(mw), @(mh)]];
  };

  addMode(w, h);
  double aspect = (h > 0) ? ((double)w / (double)h) : (16.0 / 9.0);
  BOOL isLandscape16x9 = (w >= h && std::fabs(aspect - (16.0 / 9.0)) < 0.09);
  if (isLandscape16x9) {
    // Full macOS 4K external monitor scaling ladder:
    // 3840x2160 (1x native 4K), 3008x1692 (2x HiDPI), 2560x1440 (2x HiDPI), 1920x1080 (2x HiDPI = 4K),
    // 1600x900 (2x HiDPI), 1280x720 (2x HiDPI = 2560x1440)
    const int std16x9[][2] = {
      {3840, 2160},
      {3008, 1692},
      {2560, 1440},
      {1920, 1080},
      {1600, 900},
      {1280, 720}
    };
    for (size_t i = 0; i < sizeof(std16x9) / sizeof(std16x9[0]); i++) {
      addMode(std16x9[i][0], std16x9[i][1]);
    }
  }
  if (extraModes) {
    for (id item in extraModes) {
      if (![item isKindOfClass:[NSDictionary class]]) continue;
      int ew = [item[@"width"] respondsToSelector:@selector(intValue)] ? [item[@"width"] intValue] : 0;
      int eh = [item[@"height"] respondsToSelector:@selector(intValue)] ? [item[@"height"] intValue] : 0;
      addMode(ew, eh);
    }
  }
  NSMutableArray* modeObjs = [NSMutableArray array];
  for (NSArray* spec in modeSpecs) {
    unsigned int mw = (unsigned int)[spec[0] intValue];
    unsigned int mh = (unsigned int)[spec[1] intValue];
    id mObj = [[modeCls alloc] initWithWidth:mw height:mh refreshRate:rr];
    if (mObj) [modeObjs addObject:mObj];
  }
  id settings = [[settingsCls alloc] init];
  [settings setValue:@(enableHiDPI ? 1 : 0) forKey:@"hiDPI"];
  if (modeObjs.count > 0) {
    [settings setValue:modeObjs forKey:@"modes"];
  }
  return settings;
}

static void postKey(CGKeyCode code, bool down, CGEventFlags flags) {
  bool isModifierOnly = (code == 0x36 || code == 0x37 || code == 0x38 || code == 0x39 ||
                         code == 0x3A || code == 0x3B || code == 0x3C || code == 0x3D || code == 0x3E);
  CGEventRef ev = CGEventCreateKeyboardEvent(nullptr, code, down);
  if (!ev) return;
  if (isModifierOnly) {
    CGEventSetType(ev, kCGEventFlagsChanged);
  }
  CGEventSetFlags(ev, flags);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
}

static NSString* toJsonString(NSDictionary* dict) {
  NSData* data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:nil];
  if (!data) return @"{\"ok\":false}";
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

static std::string runCommandJson(const std::string& inputStr) {
  @autoreleasepool {
    NSData* data = [NSData dataWithBytes:inputStr.data() length:inputStr.size()];
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) {
      return "{\"ok\":false,\"error\":\"invalid_json\"}";
    }
    NSDictionary* cmd = (NSDictionary*)obj;
    NSString* type = [cmd[@"type"] isKindOfClass:[NSString class]] ? cmd[@"type"] : @"";
    BOOL trusted = AXIsProcessTrusted();
    int displayIndex = [cmd[@"displayIndex"] respondsToSelector:@selector(intValue)] ? [cmd[@"displayIndex"] intValue] : 0;
    uint32_t explicitDisplayId = [cmd[@"displayId"] respondsToSelector:@selector(unsignedIntValue)] ? [cmd[@"displayId"] unsignedIntValue] : 0;

    if ([type isEqualToString:@"ping"]) {
      CGEventRef probe = CGEventCreate(nullptr);
      CGPoint loc = probe ? CGEventGetLocation(probe) : CGPointZero;
      if (probe) CFRelease(probe);
      return [toJsonString(@{
        @"ok": @YES,
        @"inProcess": @YES,
        @"trusted": @(trusted),
        @"displays": getDisplayList(),
        @"cursor": @{ @"x": @(loc.x), @"y": @(loc.y) }
      }) UTF8String];
    }

    if ([type isEqualToString:@"prompt_accessibility"]) {
      NSDictionary* opts = @{ (__bridge NSString*)kAXTrustedCheckOptionPrompt: @YES };
      BOOL nowTrusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(nowTrusted) }) UTF8String];
    }

    if ([type isEqualToString:@"list_display_modes"]) {
      CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
      CGRect bounds = CGDisplayBounds(did);
      NSDictionary* current = @{ @"width": @((int)bounds.size.width), @"height": @((int)bounds.size.height) };
      NSDictionary* opts = @{ (__bridge NSString*)kCGDisplayShowDuplicateLowResolutionModes: @YES };
      CFArrayRef rawModes = CGDisplayCopyAllDisplayModes(did, (__bridge CFDictionaryRef)opts);
      NSMutableDictionary* bestByKey = [NSMutableDictionary dictionary];
      if (rawModes) {
        CFIndex count = CFArrayGetCount(rawModes);
        for (CFIndex i = 0; i < count; i++) {
          CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(rawModes, i);
          size_t w = CGDisplayModeGetWidth(m);
          size_t h = CGDisplayModeGetHeight(m);
          if (w < 1024 || h < 600) continue;
          size_t pw = CGDisplayModeGetPixelWidth(m);
          double rr = CGDisplayModeGetRefreshRate(m);
          int refresh = (int)llround(rr > 0 ? rr : 60);
          BOOL hidpi = pw >= w * 2;
          NSString* key = [NSString stringWithFormat:@"%zux%zu", w, h];
          NSDictionary* prev = bestByKey[key];
          if (!prev || (hidpi && ![prev[@"hidpi"] boolValue]) ||
              (hidpi == [prev[@"hidpi"] boolValue] && refresh > [prev[@"refreshRate"] intValue])) {
            bestByKey[key] = @{ @"width": @(w), @"height": @(h), @"refreshRate": @(refresh), @"hidpi": @(hidpi) };
          }
        }
        CFRelease(rawModes);
      }
      NSArray* sorted = [[bestByKey allValues] sortedArrayUsingComparator:^NSComparisonResult(NSDictionary* a, NSDictionary* b) {
        int wa = [a[@"width"] intValue], wb = [b[@"width"] intValue];
        if (wa != wb) return wa > wb ? NSOrderedAscending : NSOrderedDescending;
        int ha = [a[@"height"] intValue], hb = [b[@"height"] intValue];
        return ha > hb ? NSOrderedAscending : (ha < hb ? NSOrderedDescending : NSOrderedSame);
      }];
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted), @"current": current, @"modes": sorted }) UTF8String];
    }

    if ([type isEqualToString:@"set_display_mode"]) {
      int w = [cmd[@"width"] respondsToSelector:@selector(intValue)] ? [cmd[@"width"] intValue] : 0;
      int h = [cmd[@"height"] respondsToSelector:@selector(intValue)] ? [cmd[@"height"] intValue] : 0;
      if (w <= 0 || h <= 0) {
        return "{\"ok\":false,\"error\":\"missing_width_or_height\"}";
      }
      CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
      NSDictionary* opts = @{ (__bridge NSString*)kCGDisplayShowDuplicateLowResolutionModes: @YES };
      CFArrayRef rawModes = CGDisplayCopyAllDisplayModes(did, (__bridge CFDictionaryRef)opts);
      CGDisplayModeRef chosen = nullptr;
      BOOL chosenHi = NO;
      double chosenRR = -1;
      if (rawModes) {
        CFIndex count = CFArrayGetCount(rawModes);
        for (CFIndex i = 0; i < count; i++) {
          CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(rawModes, i);
          if ((int)CGDisplayModeGetWidth(m) == w && (int)CGDisplayModeGetHeight(m) == h) {
            BOOL hi = CGDisplayModeGetPixelWidth(m) >= (size_t)w * 2;
            double rr = CGDisplayModeGetRefreshRate(m);
            if (!chosen || (hi && !chosenHi) || (hi == chosenHi && rr > chosenRR)) {
              chosen = m;
              chosenHi = hi;
              chosenRR = rr;
            }
          }
        }
      }
      BOOL applied = NO;
      if (chosen) {
        CGDisplayConfigRef cfg = nullptr;
        if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess) {
          CGConfigureDisplayWithDisplayMode(cfg, did, chosen, nullptr);
          applied = (CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess);
        }
      }
      if (rawModes) CFRelease(rawModes);
      return [toJsonString(@{ @"ok": @(applied), @"inProcess": @YES, @"width": @(w), @"height": @(h), @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"mouse_move"]) {
      double nx = [cmd[@"nx"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"nx"] doubleValue] : 0.5;
      double ny = [cmd[@"ny"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"ny"] doubleValue] : 0.5;
      CGPoint pt = targetPoint(nx, ny, displayIndex, explicitDisplayId);
      int64_t dx = (gLastMouseX >= 0) ? llround(pt.x - gLastMouseX) : 0;
      int64_t dy = (gLastMouseY >= 0) ? llround(pt.y - gLastMouseY) : 0;
      gLastMouseX = pt.x;
      gLastMouseY = pt.y;
      NSString* dragging = [cmd[@"dragging"] isKindOfClass:[NSString class]] ? [cmd[@"dragging"] lowercaseString] : @"";
      CGEventType evType = kCGEventMouseMoved;
      CGMouseButton btn = kCGMouseButtonLeft;
      int64_t sideBtnNum = -1;
      if ([dragging isEqualToString:@"left"]) { evType = kCGEventLeftMouseDragged; btn = kCGMouseButtonLeft; }
      else if ([dragging isEqualToString:@"right"]) { evType = kCGEventRightMouseDragged; btn = kCGMouseButtonRight; }
      else if ([dragging isEqualToString:@"middle"]) { evType = kCGEventOtherMouseDragged; btn = kCGMouseButtonCenter; sideBtnNum = 2; }
      else if ([dragging isEqualToString:@"back"]) { evType = kCGEventOtherMouseDragged; btn = static_cast<CGMouseButton>(3); sideBtnNum = 3; }
      else if ([dragging isEqualToString:@"forward"]) { evType = kCGEventOtherMouseDragged; btn = static_cast<CGMouseButton>(4); sideBtnNum = 4; }
      CGEventRef ev = CGEventCreateMouseEvent(nullptr, evType, pt, btn);
      if (ev) {
        if (sideBtnNum >= 0) {
          CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, sideBtnNum);
        }
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, dx);
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, dy);
        NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : nil;
        if (mods.count > 0) CGEventSetFlags(ev, flagsFromArray(mods));
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"mouse_down"] || [type isEqualToString:@"mouse_up"]) {
      BOOL hasNorm = [cmd[@"nx"] respondsToSelector:@selector(doubleValue)] &&
                     [cmd[@"ny"] respondsToSelector:@selector(doubleValue)];
      BOOL useCurrent = [cmd[@"useCurrentPos"] boolValue] || !hasNorm;
      BOOL wasOutside = NO;
      CGPoint pt = useCurrent
        ? currentCursorInDisplay(displayIndex, explicitDisplayId, &wasOutside)
        : targetPoint([cmd[@"nx"] doubleValue], [cmd[@"ny"] doubleValue], displayIndex, explicitDisplayId);
      int clickCount = [cmd[@"clickCount"] respondsToSelector:@selector(intValue)]
        ? std::max(1, [cmd[@"clickCount"] intValue])
        : 1;
      NSString* btnStr = [cmd[@"button"] isKindOfClass:[NSString class]] ? [cmd[@"button"] lowercaseString] : @"left";
      bool isDown = [type isEqualToString:@"mouse_down"];
      if (isDown && (!useCurrent || wasOutside ||
                     (clickCount <= 1 && (std::abs(pt.x - gLastMouseX) > 1.0 || std::abs(pt.y - gLastMouseY) > 1.0)))) {
        // Move cursor explicitly first so macOS focuses the window under touch before click
        CGEventRef moveEv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
        if (moveEv) {
          CGEventPost(kCGHIDEventTap, moveEv);
          CFRelease(moveEv);
        }
      }
      gLastMouseX = pt.x;
      gLastMouseY = pt.y;
      CGMouseButton btn = kCGMouseButtonLeft;
      CGEventType evType = isDown ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
      int64_t buttonNumber = -1;
      if ([btnStr isEqualToString:@"right"]) {
        btn = kCGMouseButtonRight;
        evType = isDown ? kCGEventRightMouseDown : kCGEventRightMouseUp;
      } else if ([btnStr isEqualToString:@"middle"]) {
        btn = kCGMouseButtonCenter;
        evType = isDown ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
        buttonNumber = 2;
      } else if ([btnStr isEqualToString:@"back"]) {
        btn = static_cast<CGMouseButton>(3);
        evType = isDown ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
        buttonNumber = 3;
      } else if ([btnStr isEqualToString:@"forward"]) {
        btn = static_cast<CGMouseButton>(4);
        evType = isDown ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
        buttonNumber = 4;
      }
      CGEventRef ev = CGEventCreateMouseEvent(nullptr, evType, pt, btn);
      if (ev) {
        if (buttonNumber >= 0) {
          CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, buttonNumber);
        }
        if ([cmd[@"clickCount"] respondsToSelector:@selector(intValue)]) {
          CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clickCount);
        }
        uint32_t bit = buttonBitForName(btnStr);
        if (isDown) gPressedButtonsMask |= bit;
        else gPressedButtonsMask &= ~bit;
        NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : nil;
        if (mods.count > 0) CGEventSetFlags(ev, flagsFromArray(mods));
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"mouse_wheel"]) {
      int32_t dy = [cmd[@"dy"] respondsToSelector:@selector(intValue)] ? [cmd[@"dy"] intValue] : 0;
      int32_t dx = [cmd[@"dx"] respondsToSelector:@selector(intValue)] ? [cmd[@"dx"] intValue] : 0;
      CGPoint scrollPt = CGPointZero;
      BOOL hasNorm = [cmd[@"nx"] respondsToSelector:@selector(doubleValue)] &&
                     [cmd[@"ny"] respondsToSelector:@selector(doubleValue)];
      BOOL useCurrent = [cmd[@"useCurrentPos"] boolValue] || !hasNorm;
      if (!useCurrent && hasNorm) {
        scrollPt = targetPoint([cmd[@"nx"] doubleValue], [cmd[@"ny"] doubleValue], displayIndex, explicitDisplayId);
        gLastMouseX = scrollPt.x;
        gLastMouseY = scrollPt.y;
        CGEventRef moveEv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, scrollPt, kCGMouseButtonLeft);
        if (moveEv) {
          CGEventPost(kCGHIDEventTap, moveEv);
          CFRelease(moveEv);
        }
      } else {
        BOOL wasOutside = NO;
        scrollPt = currentCursorInDisplay(displayIndex, explicitDisplayId, &wasOutside);
        gLastMouseX = scrollPt.x;
        gLastMouseY = scrollPt.y;
        if (wasOutside) {
          CGEventRef moveEv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, scrollPt, kCGMouseButtonLeft);
          if (moveEv) {
            CGEventPost(kCGHIDEventTap, moveEv);
            CFRelease(moveEv);
          }
        }
      }
      CGEventRef ev = CGEventCreateScrollWheelEvent(nullptr, kCGScrollEventUnitPixel, 2, dy, dx);
      if (ev) {
        CGEventSetLocation(ev, scrollPt);
        NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : nil;
        if (mods.count > 0) CGEventSetFlags(ev, flagsFromArray(mods));
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"key_event"]) {
      NSString* codeStr = [cmd[@"code"] isKindOfClass:[NSString class]] ? cmd[@"code"] : @"";
      int vk = keyCodeFromDOM(codeStr);
      if (vk >= 0) {
        NSString* action = [cmd[@"action"] isKindOfClass:[NSString class]] ? cmd[@"action"] : @"down";
        bool down = ![action isEqualToString:@"up"];
        NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : @[];
        postKey((CGKeyCode)vk, down, flagsFromArray(mods));
        return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
      }
      return [toJsonString(@{ @"ok": @NO, @"inProcess": @YES, @"error": @"unsupported_key_code", @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"shortcut"]) {
      NSString* combo = [cmd[@"combo"] isKindOfClass:[NSString class]] ? cmd[@"combo"] : @"";
      if ([combo isEqualToString:@"Win+D"]) {
        postKey(0x67, true, 0); postKey(0x67, false, 0);
      } else if ([combo isEqualToString:@"Alt+Tab"]) {
        postKey(0x30, true, kCGEventFlagMaskCommand); postKey(0x30, false, kCGEventFlagMaskCommand);
      } else if ([combo isEqualToString:@"Cmd+C"]) {
        postKey(0x08, true, kCGEventFlagMaskCommand); postKey(0x08, false, kCGEventFlagMaskCommand);
      } else if ([combo isEqualToString:@"Cmd+V"]) {
        postKey(0x09, true, kCGEventFlagMaskCommand); postKey(0x09, false, kCGEventFlagMaskCommand);
      } else if ([combo isEqualToString:@"LockScreen"]) {
        postKey(0x0C, true, kCGEventFlagMaskControl | kCGEventFlagMaskCommand);
        postKey(0x0C, false, kCGEventFlagMaskControl | kCGEventFlagMaskCommand);
      }
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"release_all_mouse"]) {
      BOOL wasOutside = NO;
      CGPoint cur = currentCursorInDisplay(displayIndex, explicitDisplayId, &wasOutside);
      releaseAllMouseButtonsNative(cur);
      return [toJsonString(@{ @"ok": @YES, @"inProcess": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"mouse_move_relative"]) {
      double dx = [cmd[@"dx"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"dx"] doubleValue] : 0.0;
      double dy = [cmd[@"dy"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"dy"] doubleValue] : 0.0;
      CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
      CGRect bounds = CGDisplayBounds(did);
      BOOL wasOutside = NO;
      CGPoint cur = currentCursorInDisplay(displayIndex, explicitDisplayId, &wasOutside);
      // MouseEdgePointCompensator: clamp inside active display bounds
      double nx = std::min(bounds.origin.x + bounds.size.width - 1.0, std::max(bounds.origin.x, cur.x + dx));
      double ny = std::min(bounds.origin.y + bounds.size.height - 1.0, std::max(bounds.origin.y, cur.y + dy));
      gLastMouseX = nx;
      gLastMouseY = ny;
      NSString* dragging = [cmd[@"dragging"] isKindOfClass:[NSString class]] ? [cmd[@"dragging"] lowercaseString] : @"";
      CGEventType evType = kCGEventMouseMoved;
      CGMouseButton btn = kCGMouseButtonLeft;
      int64_t sideBtnNum = -1;
      if ([dragging isEqualToString:@"left"]) {
        evType = kCGEventLeftMouseDragged;
        btn = kCGMouseButtonLeft;
      } else if ([dragging isEqualToString:@"right"]) {
        evType = kCGEventRightMouseDragged;
        btn = kCGMouseButtonRight;
      } else if ([dragging isEqualToString:@"middle"]) {
        evType = kCGEventOtherMouseDragged;
        btn = kCGMouseButtonCenter;
        sideBtnNum = 2;
      } else if ([dragging isEqualToString:@"back"]) {
        evType = kCGEventOtherMouseDragged;
        btn = static_cast<CGMouseButton>(3);
        sideBtnNum = 3;
      } else if ([dragging isEqualToString:@"forward"]) {
        evType = kCGEventOtherMouseDragged;
        btn = static_cast<CGMouseButton>(4);
        sideBtnNum = 4;
      }
      CGEventRef ev = CGEventCreateMouseEvent(nullptr, evType, CGPointMake(nx, ny), btn);
      if (ev) {
        if (sideBtnNum >= 0) {
          CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, sideBtnNum);
        }
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, llround(dx));
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, llround(dy));
        NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : nil;
        if (mods.count > 0) CGEventSetFlags(ev, flagsFromArray(mods));
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
      return [toJsonString(@{ @"ok": @YES, @"x": @(nx), @"y": @(ny), @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"gesture_zoom"]) {
      double delta = [cmd[@"delta"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"delta"] doubleValue] : 0.0;
      if ([cmd[@"nx"] respondsToSelector:@selector(doubleValue)] && [cmd[@"ny"] respondsToSelector:@selector(doubleValue)]) {
        CGPoint pt = targetPoint([cmd[@"nx"] doubleValue], [cmd[@"ny"] doubleValue], displayIndex, explicitDisplayId);
        CGEventRef mv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
        if (mv) {
          CGEventPost(kCGHIDEventTap, mv);
          CFRelease(mv);
        }
      }
      if (std::abs(delta) > 0.001) {
        CGKeyCode zoomKey = (delta > 0) ? 0x18 : 0x1B; // Equal(+) / Minus(-)
        postKey(zoomKey, true, kCGEventFlagMaskCommand);
        postKey(zoomKey, false, kCGEventFlagMaskCommand);
      }
      return [toJsonString(@{ @"ok": @YES, @"delta": @(delta), @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"gamepad_state"]) {
      static bool sPrevButtons[16] = {false};
      static bool sPrevWasd[4] = {false}; // W, A, S, D
      static const CGKeyCode kWasdCodes[4] = {0x0D, 0x00, 0x01, 0x02};
      static const int kBtnMapIdx[10] = {0, 1, 2, 3, 4, 5, 9, 12, 13, 14};
      static const CGKeyCode kBtnMapCodes[10] = {0x31, 0x35, 0x0E, 0x0F, 0x0C, 0x03, 0x24, 0x7E, 0x7D, 0x7B};

      NSArray* axes = [cmd[@"axes"] isKindOfClass:[NSArray class]] ? cmd[@"axes"] : @[];
      NSArray* buttons = [cmd[@"buttons"] isKindOfClass:[NSArray class]] ? cmd[@"buttons"] : @[];
      double lx = axes.count > 0 ? [axes[0] doubleValue] : 0.0;
      double ly = axes.count > 1 ? [axes[1] doubleValue] : 0.0;
      double rx = axes.count > 2 ? [axes[2] doubleValue] : 0.0;
      double ry = axes.count > 3 ? [axes[3] doubleValue] : 0.0;

      // Right stick -> relative mouse look
      if (std::abs(rx) > 0.14 || std::abs(ry) > 0.14) {
        double mdx = rx * 18.0;
        double mdy = ry * 18.0;
        CGDirectDisplayID did = pickDisplayID(displayIndex, explicitDisplayId);
        CGRect bounds = CGDisplayBounds(did);
        CGEventRef probe = CGEventCreate(nullptr);
        CGPoint cur = probe ? CGEventGetLocation(probe) : CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
        if (probe) CFRelease(probe);
        double tx = std::min(bounds.origin.x + bounds.size.width - 1.0, std::max(bounds.origin.x, cur.x + mdx));
        double ty = std::min(bounds.origin.y + bounds.size.height - 1.0, std::max(bounds.origin.y, cur.y + mdy));
        CGEventRef mev = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, CGPointMake(tx, ty), kCGMouseButtonLeft);
        if (mev) {
          CGEventSetIntegerValueField(mev, kCGMouseEventDeltaX, llround(mdx));
          CGEventSetIntegerValueField(mev, kCGMouseEventDeltaY, llround(mdy));
          CGEventPost(kCGHIDEventTap, mev);
          CFRelease(mev);
        }
      }

      // Left stick -> WASD
      bool curWasd[4] = { ly < -0.35, lx < -0.35, ly > 0.35, lx > 0.35 };
      for (int i = 0; i < 4; i++) {
        if (curWasd[i] != sPrevWasd[i]) {
          sPrevWasd[i] = curWasd[i];
          postKey(kWasdCodes[i], curWasd[i], 0);
        }
      }

      // Triggers RT(7)/LT(6) -> left/right mouse clicks
      for (int trig = 6; trig <= 7; trig++) {
        bool pressed = (buttons.count > (NSUInteger)trig) ? [buttons[trig] boolValue] : false;
        if (pressed != sPrevButtons[trig]) {
          sPrevButtons[trig] = pressed;
          CGEventRef probe = CGEventCreate(nullptr);
          CGPoint cur = probe ? CGEventGetLocation(probe) : CGPointZero;
          if (probe) CFRelease(probe);
          CGEventType evType = (trig == 7)
            ? (pressed ? kCGEventLeftMouseDown : kCGEventLeftMouseUp)
            : (pressed ? kCGEventRightMouseDown : kCGEventRightMouseUp);
          CGMouseButton mbtn = (trig == 7) ? kCGMouseButtonLeft : kCGMouseButtonRight;
          CGEventRef cev = CGEventCreateMouseEvent(nullptr, evType, cur, mbtn);
          if (cev) { CGEventPost(kCGHIDEventTap, cev); CFRelease(cev); }
        }
      }

      // Digital face & D-pad buttons -> macOS keys
      for (int i = 0; i < 10; i++) {
        int bIdx = kBtnMapIdx[i];
        bool pressed = (buttons.count > (NSUInteger)bIdx) ? [buttons[bIdx] boolValue] : false;
        if (pressed != sPrevButtons[bIdx]) {
          sPrevButtons[bIdx] = pressed;
          postKey(kBtnMapCodes[i], pressed, 0);
        }
      }
      // D-pad Right (15)
      bool dRight = (buttons.count > 15) ? [buttons[15] boolValue] : false;
      if (dRight != sPrevButtons[15]) {
        sPrevButtons[15] = dRight;
        postKey(0x7C, dRight, 0);
      }

      return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"text_input"]) {
      NSString* text = [cmd[@"text"] isKindOfClass:[NSString class]] ? cmd[@"text"] : @"";
      if (text.length > 0) {
        std::vector<UniChar> chars(text.length);
        [text getCharacters:chars.data() range:NSMakeRange(0, text.length)];
        CGEventRef down = CGEventCreateKeyboardEvent(nullptr, 0, true);
        CGEventRef up = CGEventCreateKeyboardEvent(nullptr, 0, false);
        if (down && up) {
          CGEventKeyboardSetUnicodeString(down, (UniCharCount)chars.size(), chars.data());
          CGEventKeyboardSetUnicodeString(up, (UniCharCount)chars.size(), chars.data());
          CGEventPost(kCGHIDEventTap, down);
          CGEventPost(kCGHIDEventTap, up);
        }
        if (down) CFRelease(down);
        if (up) CFRelease(up);
      }
      return [toJsonString(@{ @"ok": @YES, @"length": @(text.length), @"trusted": @(trusted) }) UTF8String];
    }

    if ([type isEqualToString:@"get_audio_state"]) {
      AudioDeviceID dev = getDefaultOutputAudioDevice();
      BOOL muted = NO;
      BOOL ok = getDeviceMuteState(dev, &muted);
      return [toJsonString(@{ @"ok": @(ok), @"muted": @(muted), @"deviceId": @(dev) }) UTF8String];
    }

    if ([type isEqualToString:@"set_audio_mute"]) {
      BOOL targetMute = [cmd[@"muted"] boolValue];
      AudioDeviceID dev = getDefaultOutputAudioDevice();
      BOOL ok = setDeviceMuteState(dev, targetMute);
      BOOL actualMuted = targetMute;
      getDeviceMuteState(dev, &actualMuted);
      return [toJsonString(@{ @"ok": @(ok), @"muted": @(actualMuted), @"deviceId": @(dev) }) UTF8String];
    }

    if ([type isEqualToString:@"get_cursor_info"]) {
      CGEventRef probe = CGEventCreate(nullptr);
      CGPoint loc = probe ? CGEventGetLocation(probe) : CGPointZero;
      if (probe) CFRelease(probe);

      NSString* lastHash = [cmd[@"lastHash"] isKindOfClass:[NSString class]] ? cmd[@"lastHash"] : @"";
      BOOL cursorVisible = CGCursorIsVisible() ? YES : NO;
      if (!cursorVisible) {
        NSString* hiddenHash = @"HIDDEN";
        BOOL changed = ![hiddenHash isEqualToString:lastHash];
        return [toJsonString(@{
          @"ok": @YES,
          @"changed": @(changed),
          @"shapeHash": hiddenHash,
          @"x": @(loc.x),
          @"y": @(loc.y),
          @"visible": @NO
        }) UTF8String];
      }
      NSCursor* cur = [NSCursor currentSystemCursor];
      if (!cur) {
        return [toJsonString(@{ @"ok": @YES, @"changed": @NO, @"visible": @NO }) UTF8String];
      }

      NSPoint hs = cur.hotSpot;
      NSImage* img = cur.image;
      NSSize ptSz = img ? img.size : NSMakeSize(16, 16);
      NSData* pngData = nil;
      double outW = std::max(8.0, ptSz.width > 0 ? ptSz.width : 16.0);
      double outH = std::max(8.0, ptSz.height > 0 ? ptSz.height : 16.0);
      double outHx = std::max(0.0, hs.x);
      double outHy = std::max(0.0, hs.y);

      if (img) {
        NSRect proposed = NSMakeRect(0, 0, outW, outH);
        CGImageRef cgImg = [img CGImageForProposedRect:&proposed context:nil hints:nil];
        if (cgImg) {
          size_t pixW = CGImageGetWidth(cgImg);
          size_t pixH = CGImageGetHeight(cgImg);
          // Cap bitmap to 32x32 CSS/bitmap pixels so Chrome custom CSS cursor stays sharp & fast
          double maxDim = 32.0;
          double scaleDown = (std::max(outW, outH) > maxDim) ? (maxDim / std::max(outW, outH)) : 1.0;
          size_t targetW = std::max<size_t>(8, (size_t)llround(outW * scaleDown));
          size_t targetH = std::max<size_t>(8, (size_t)llround(outH * scaleDown));
          outHx = std::min((double)targetW - 1.0, std::max(0.0, outHx * scaleDown));
          outHy = std::min((double)targetH - 1.0, std::max(0.0, outHy * scaleDown));
          outW = (double)targetW;
          outH = (double)targetH;

          if (pixW == targetW && pixH == targetH) {
            NSBitmapImageRep* rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImg];
            pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
          } else {
            CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
            CGContextRef ctx = CGBitmapContextCreate(nullptr, targetW, targetH, 8, targetW * 4, cs,
                                                     kCGBitmapByteOrder32Host | kCGImageAlphaPremultipliedFirst);
            CGColorSpaceRelease(cs);
            if (ctx) {
              CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
              CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)targetW, (CGFloat)targetH), cgImg);
              CGImageRef resized = CGBitmapContextCreateImage(ctx);
              CGContextRelease(ctx);
              if (resized) {
                NSBitmapImageRep* rep = [[NSBitmapImageRep alloc] initWithCGImage:resized];
                pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                CGImageRelease(resized);
              }
            }
          }
        }
      }

      if (!pngData || pngData.length == 0) {
        return [toJsonString(@{
          @"ok": @YES,
          @"changed": @NO,
          @"x": @(loc.x),
          @"y": @(loc.y),
          @"visible": @YES
        }) UTF8String];
      }

      // 64-bit FNV-1a digest over PNG bytes + hotspot
      uint64_t hval = 14695981039346656037ULL;
      const uint8_t* raw = (const uint8_t*)pngData.bytes;
      for (NSUInteger i = 0; i < pngData.length; i++) {
        hval ^= raw[i];
        hval *= 1099511628211ULL;
      }
      hval ^= (uint64_t)llround(outHx * 100);
      hval *= 1099511628211ULL;
      hval ^= (uint64_t)llround(outHy * 100);
      hval *= 1099511628211ULL;
      NSString* shapeHash = [NSString stringWithFormat:@"V_%016llx", (unsigned long long)hval];

      if (lastHash.length > 0 && [shapeHash isEqualToString:lastHash]) {
        return [toJsonString(@{
          @"ok": @YES,
          @"changed": @NO,
          @"shapeHash": shapeHash,
          @"visible": @YES
        }) UTF8String];
      }

      NSString* pngB64 = [pngData base64EncodedStringWithOptions:0];
      return [toJsonString(@{
        @"ok": @YES,
        @"changed": @YES,
        @"shapeHash": shapeHash,
        @"x": @(loc.x),
        @"y": @(loc.y),
        @"hotspotX": @(llround(outHx)),
        @"hotspotY": @(llround(outHy)),
        @"width": @(outW),
        @"height": @(outH),
        @"visible": @YES,
        @"pngBase64": pngB64 ?: @""
      }) UTF8String];
    }

    if ([type isEqualToString:@"get_machine_uuid"]) {
      return [toJsonString(@{ @"ok": @YES, @"uuid": readHardwareUUID() }) UTF8String];
    }

    if ([type isEqualToString:@"list_virtual_displays"]) {
      initVirtualDisplayStore();
      NSMutableArray* items = [NSMutableArray array];
      for (NSNumber* key in gVirtualDisplays) {
        CGDirectDisplayID did = (CGDirectDisplayID)[key unsignedIntValue];
        CGRect bounds = CGDisplayBounds(did);
        [items addObject:@{
          @"displayId": key,
          @"width": @((int)bounds.size.width),
          @"height": @((int)bounds.size.height)
        }];
      }
      return [toJsonString(@{ @"ok": @YES, @"displays": items, @"count": @(items.count) }) UTF8String];
    }

    if ([type isEqualToString:@"create_virtual_display"]) {
      initVirtualDisplayStore();
      int rawW = [cmd[@"width"] respondsToSelector:@selector(intValue)] ? [cmd[@"width"] intValue] : 1920;
      int rawH = [cmd[@"height"] respondsToSelector:@selector(intValue)] ? [cmd[@"height"] intValue] : 1080;
      int w = std::min(3840, std::max(480, rawW)) & ~1;
      int h = std::min(3840, std::max(480, rawH)) & ~1;
      double rawRr = [cmd[@"refreshRate"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"refreshRate"] doubleValue] : 60.0;
      double rr = (rawRr >= 90.0) ? 120.0 : 60.0;
      BOOL hiDPI = [cmd[@"hiDPI"] boolValue];
      if (w * 2 > 6016 || h * 2 > 6016) {
        hiDPI = NO;
      }
      int scaleMul = hiDPI ? 2 : 1;
      int maxLogSide = std::max(w, h);

      NSArray* extraModes = [cmd[@"extraModes"] isKindOfClass:[NSArray class]] ? cmd[@"extraModes"] : nil;
      if (extraModes) {
        for (id item in extraModes) {
          if (![item isKindOfClass:[NSDictionary class]]) continue;
          int ew = [item[@"width"] respondsToSelector:@selector(intValue)] ? [item[@"width"] intValue] : 0;
          int eh = [item[@"height"] respondsToSelector:@selector(intValue)] ? [item[@"height"] intValue] : 0;
          ew = std::min(3840, std::max(480, ew)) & ~1;
          eh = std::min(3840, std::max(480, eh)) & ~1;
          if (ew * scaleMul <= 6016 && eh * scaleMul <= 6016) {
            maxLogSide = std::max(maxLogSide, std::max(ew, eh));
          }
        }
      }
      // 6016px backing allows real macOS 4K Retina scaled modes (2560x1440@2x = 5120x2880, 3008x1692@2x = 6016x3384)
      // while keeping 3840x2160 as 1x native 4K without allocating an 8K framebuffer.
      double aspect = (h > 0) ? ((double)w / (double)h) : (16.0 / 9.0);
      BOOL isLandscape16x9 = (w >= h && std::fabs(aspect - (16.0 / 9.0)) < 0.09);
      int maxBound = isLandscape16x9 ? 6016 : std::min(6016, std::max(3840, maxLogSide * scaleMul));
      NSString* vName = [cmd[@"name"] isKindOfClass:[NSString class]] ? cmd[@"name"] : @"Polaris 4K 虚拟扩展屏";

      Class descCls = NSClassFromString(@"CGVirtualDisplayDescriptor");
      Class dispCls = NSClassFromString(@"CGVirtualDisplay");
      if (!descCls || !dispCls) {
        return [toJsonString(@{ @"ok": @NO, @"supported": @NO, @"error": @"CGVirtualDisplay private SPI unavailable on this OS" }) UTF8String];
      }

      id desc = [[descCls alloc] init];
      [desc setValue:vName forKey:@"name"];
      [desc setValue:@(maxBound) forKey:@"maxPixelsWide"];
      [desc setValue:@(maxBound) forKey:@"maxPixelsHigh"];
      // Match real display physical aspect ratio (e.g. 27" 16:9 4K monitor = 597x336mm) so macOS scales icons & fonts accurately.
      double physWmm = 597.0;
      double physHmm = 336.0;
      if (w >= h) {
        physWmm = (maxLogSide <= 1500 && !isLandscape16x9) ? 310.0 : 597.0;
        physHmm = std::max(120.0, physWmm * ((double)h / (double)std::max(1, w)));
      } else {
        physHmm = 336.0;
        physWmm = std::max(120.0, physHmm * ((double)w / (double)std::max(1, h)));
      }
      CGSize physSize = CGSizeMake(physWmm, physHmm);
      [desc setValue:[NSValue valueWithSize:NSSizeFromCGSize(physSize)] forKey:@"sizeInMillimeters"];
      // macOS refuses a second virtual display with the same vendor/product/serial (initWithDescriptor: returns nil),
      // and every process used to start at serial 1, so a second Polaris instance (or a restart while the old one is
      // still alive) could never create one. Seed the serial per process and skip any identity already online.
      static uint32_t sVirtualSerial = 0;
      if (sVirtualSerial == 0) sVirtualSerial = 1 + ((((uint32_t)getpid()) * 7919u) % 100000u) * 16u;
      uint32_t nextSerial = 0;
      {
        uint32_t onlineN = 0;
        CGGetOnlineDisplayList(0, nullptr, &onlineN);
        std::vector<CGDirectDisplayID> online(onlineN);
        if (onlineN > 0) CGGetOnlineDisplayList(onlineN, online.data(), &onlineN);
        for (int guard = 0; guard < 64; guard++) {
          uint32_t cand = sVirtualSerial++;
          bool taken = false;
          for (uint32_t i = 0; i < onlineN; i++) {
            if (CGDisplayVendorNumber(online[i]) == 0x1337u && CGDisplaySerialNumber(online[i]) == cand) taken = true;
          }
          if (!taken) { nextSerial = cand; break; }
        }
        if (nextSerial == 0) nextSerial = sVirtualSerial++;
      }
      [desc setValue:@(0x1337u) forKey:@"vendorID"];
      [desc setValue:@(0x4460u + (nextSerial % 200u)) forKey:@"productID"];
      [desc setValue:@(nextSerial) forKey:@"serialNum"];
      dispatch_queue_t q = dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0);
      [desc setValue:q forKey:@"queue"];

      id settings = buildVirtualDisplaySettings(w, h, rr, hiDPI, extraModes);
      if (!settings) {
        return [toJsonString(@{ @"ok": @NO, @"supported": @NO, @"error": @"CGVirtualDisplayMode private SPI unavailable" }) UTF8String];
      }

      id vdisp = [[dispCls alloc] initWithDescriptor:desc];
      if (!vdisp) {
        return [toJsonString(@{ @"ok": @NO, @"supported": @YES, @"error": @"CGVirtualDisplay creation failed (requires App entitlement or macOS permission)" }) UTF8String];
      }
      [vdisp applySettings:settings];
      NSNumber* didNum = [vdisp valueForKey:@"displayID"];
      unsigned int did = didNum ? [didNum unsignedIntValue] : 0;
      if (did > 0) {
        gVirtualDisplays[@(did)] = vdisp;
      }
      return [toJsonString(@{
        @"ok": @(did > 0),
        @"supported": @YES,
        @"displayId": @(did),
        @"width": @(w),
        @"height": @(h),
        @"hiDPI": @(hiDPI),
        @"refreshRate": @(rr),
        @"virtualCount": @(gVirtualDisplays.count)
      }) UTF8String];
    }

    if ([type isEqualToString:@"update_virtual_display_settings"]) {
      initVirtualDisplayStore();
      unsigned int did = [cmd[@"displayId"] respondsToSelector:@selector(unsignedIntValue)] ? [cmd[@"displayId"] unsignedIntValue] : 0;
      // The main display is refused unless it is one of ours: a mirrored controller display is the main display.
      if (did == 0 || (did == CGMainDisplayID() && !(gVirtualDisplays && gVirtualDisplays[@(did)]))) {
        return [toJsonString(@{ @"ok": @NO, @"error": @"refuse_primary_display" }) UTF8String];
      }
      id vdisp = gVirtualDisplays[@(did)];
      if (!vdisp) {
        return [toJsonString(@{ @"ok": @NO, @"error": @"virtual_display_not_found" }) UTF8String];
      }
      int rawW = [cmd[@"width"] respondsToSelector:@selector(intValue)] ? [cmd[@"width"] intValue] : 1920;
      int rawH = [cmd[@"height"] respondsToSelector:@selector(intValue)] ? [cmd[@"height"] intValue] : 1080;
      int w = std::min(3840, std::max(480, rawW)) & ~1;
      int h = std::min(3840, std::max(480, rawH)) & ~1;
      double rawRr = [cmd[@"refreshRate"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"refreshRate"] doubleValue] : 60.0;
      double rr = (rawRr >= 90.0) ? 120.0 : 60.0;
      BOOL hiDPI = [cmd[@"hiDPI"] respondsToSelector:@selector(boolValue)] ? [cmd[@"hiDPI"] boolValue] : YES;
      if (w * 2 > 6016 || h * 2 > 6016) {
        hiDPI = NO;
      }
      NSArray* extraModes = [cmd[@"extraModes"] isKindOfClass:[NSArray class]] ? cmd[@"extraModes"] : nil;
      id settings = buildVirtualDisplaySettings(w, h, rr, hiDPI, extraModes);
      BOOL applied = settings
        ? [vdisp applySettings:settings]
        : NO;
      return [toJsonString(@{
        @"ok": @(applied),
        @"displayId": @(did),
        @"width": @(w),
        @"height": @(h),
        @"hiDPI": @(hiDPI)
      }) UTF8String];
    }

    if ([type isEqualToString:@"activate_virtual_display_hidpi"]) {
      unsigned int did = [cmd[@"displayId"] respondsToSelector:@selector(unsignedIntValue)] ? [cmd[@"displayId"] unsignedIntValue] : 0;
      int w = [cmd[@"width"] respondsToSelector:@selector(intValue)] ? [cmd[@"width"] intValue] : 0;
      int h = [cmd[@"height"] respondsToSelector:@selector(intValue)] ? [cmd[@"height"] intValue] : 0;
      BOOL hiDPI = [cmd[@"hiDPI"] boolValue];

      // The main display is refused unless it is one of ours: a mirrored controller display is the main display.
      if (did == 0 || (did == CGMainDisplayID() && !(gVirtualDisplays && gVirtualDisplays[@(did)]))) {
        return [toJsonString(@{ @"ok": @NO, @"error": @"refuse_primary_display" }) UTF8String];
      }

      uint32_t onlineCount = 0;
      CGGetOnlineDisplayList(0, nullptr, &onlineCount);
      NSDictionary* listOpts = @{ (__bridge NSString*)kCGDisplayShowDuplicateLowResolutionModes: @YES };
      CFArrayRef modes = CGDisplayCopyAllDisplayModes((CGDirectDisplayID)did, (__bridge CFDictionaryRef)listOpts);
      if (!modes || CFArrayGetCount(modes) == 0) {
        if (modes) CFRelease(modes);
        return [toJsonString(@{ @"ok": @YES, @"ready": @NO, @"displayId": @(did) }) UTF8String];
      }

      CFIndex count = CFArrayGetCount(modes);
      if (w > 0 && h > 0) {
        CGDisplayModeRef targetMode = nullptr;
        CGDisplayModeRef fallbackGuiMatch = nullptr;
        CGDisplayModeRef fallbackAnyMatch = nullptr;
        CGDisplayModeRef closestSameOrient = nullptr;
        int bestDiff = INT_MAX;
        BOOL bestUsable = NO;
        BOOL wantLandscape = (w >= h);
        for (CFIndex idx = 0; idx < count; idx++) {
          CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, idx);
          if (!m) continue;
          BOOL isUsable = CGDisplayModeIsUsableForDesktopGUI(m);
          size_t mw = CGDisplayModeGetWidth(m);
          size_t mh = CGDisplayModeGetHeight(m);
          size_t pw = CGDisplayModeGetPixelWidth(m);
          size_t ph = CGDisplayModeGetPixelHeight(m);
          BOOL modeIsHiDPI = (pw > mw);
          if (hiDPI) {
            if (mw == (size_t)w && mh == (size_t)h && pw == (size_t)(w * 2) && ph == (size_t)(h * 2)) {
              if (isUsable || !targetMode) targetMode = m;
              if (isUsable) break;
            }
            if (mw == (size_t)w && mh == (size_t)h && modeIsHiDPI) {
              if (isUsable && !fallbackGuiMatch) fallbackGuiMatch = m;
              if (!fallbackAnyMatch) fallbackAnyMatch = m;
            }
          } else {
            if (mw == (size_t)w && mh == (size_t)h && pw == (size_t)w && ph == (size_t)h) {
              if (isUsable || !targetMode) targetMode = m;
              if (isUsable) break;
            }
            if (mw == (size_t)w && mh == (size_t)h && !modeIsHiDPI) {
              if (isUsable && !fallbackGuiMatch) fallbackGuiMatch = m;
              if (!fallbackAnyMatch) fallbackAnyMatch = m;
            }
          }
          BOOL modeLandscape = (mw >= mh);
          if (modeIsHiDPI == hiDPI && modeLandscape == wantLandscape) {
            int dw = std::abs((int)mw - w);
            int dh = std::abs((int)mh - h);
            if (dw <= 140 && dh <= 140) {
              int diff = dw + dh;
              if ((isUsable && !bestUsable) || (isUsable == bestUsable && diff < bestDiff)) {
                bestDiff = diff;
                bestUsable = isUsable;
                closestSameOrient = m;
              }
            }
          }
        }
        if (!targetMode) targetMode = fallbackGuiMatch ? fallbackGuiMatch : (fallbackAnyMatch ? fallbackAnyMatch : closestSameOrient);
        if (targetMode) {
          CGDisplayConfigRef cfg = nullptr;
          BOOL committed = NO;
          if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess) {
            CGConfigureDisplayWithDisplayMode(cfg, (CGDirectDisplayID)did, targetMode, nullptr);
            committed = (CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess);
          }
          if (!committed) {
            CGDisplaySetDisplayMode((CGDirectDisplayID)did, targetMode, nullptr);
          }
        }
      }
      CFRelease(modes);

      CGRect actualBounds = CGDisplayBounds((CGDirectDisplayID)did);
      size_t logW = (size_t)actualBounds.size.width;
      size_t logH = (size_t)actualBounds.size.height;
      size_t pixW = logW;
      size_t pixH = logH;
      CGDisplayModeRef curMode = CGDisplayCopyDisplayMode((CGDirectDisplayID)did);
      if (curMode) {
        logW = CGDisplayModeGetWidth(curMode);
        logH = CGDisplayModeGetHeight(curMode);
        pixW = CGDisplayModeGetPixelWidth(curMode);
        pixH = CGDisplayModeGetPixelHeight(curMode);
        CGDisplayModeRelease(curMode);
      }
      return [toJsonString(@{
        @"ok": @YES,
        @"ready": @(logW > 0 && logH > 0),
        @"displayId": @(did),
        @"boundsWidth": @((int)actualBounds.size.width),
        @"boundsHeight": @((int)actualBounds.size.height),
        @"logicalWidth": @((int)logW),
        @"logicalHeight": @((int)logH),
        @"pixelWidth": @((int)pixW),
        @"pixelHeight": @((int)pixH),
        @"actualHiDPI": @(pixW > logW)
      }) UTF8String];
    }

    if ([type isEqualToString:@"mirror_to_virtual_display"]) {
      // Yosei-style: the device-shaped virtual display becomes the whole desktop (main display, menu bar, every
      // window) and the physical displays mirror it, so the controller sees the user's desktop without black bars.
      // Undone by unmirror / remove_virtual_display; macOS also undoes it when the display goes away with the process.
      initVirtualDisplayStore();
      unsigned int did = [cmd[@"displayId"] respondsToSelector:@selector(unsignedIntValue)] ? [cmd[@"displayId"] unsignedIntValue] : 0;
      if (did == 0 || !gVirtualDisplays[@(did)]) {
        return [toJsonString(@{ @"ok": @NO, @"error": @"virtual_display_not_found" }) UTF8String];
      }
      if (gMirrorMaster != 0 && gMirrorMaster != did) {
        std::vector<CGDirectDisplayID> undone;
        configureMirrorsOfVirtualDisplay(gMirrorMaster, false, &undone);
        gMirroredDisplays.clear();
        gMirrorMaster = 0;
      }
      std::vector<CGDirectDisplayID> changed;
      CGError err = configureMirrorsOfVirtualDisplay((CGDirectDisplayID)did, true, &changed);
      if (err != kCGErrorSuccess) {
        return [toJsonString(@{ @"ok": @NO, @"error": @"mirror_failed", @"cgError": @((int)err) }) UTF8String];
      }
      gMirrorMaster = (CGDirectDisplayID)did;
      gMirroredDisplays = changed;
      NSMutableArray* mirrored = [NSMutableArray array];
      for (CGDirectDisplayID d : changed) [mirrored addObject:@(d)];
      return [toJsonString(@{
        @"ok": @YES,
        @"displayId": @(did),
        @"mirrored": mirrored,
        @"mainDisplayId": @(CGMainDisplayID())
      }) UTF8String];
    }

    if ([type isEqualToString:@"unmirror_virtual_display"]) {
      if (gMirrorMaster == 0) return [toJsonString(@{ @"ok": @YES, @"mirrored": @[] }) UTF8String];
      std::vector<CGDirectDisplayID> undone;
      CGError err = configureMirrorsOfVirtualDisplay(gMirrorMaster, false, &undone);
      gMirroredDisplays.clear();
      gMirrorMaster = 0;
      return [toJsonString(@{ @"ok": @(err == kCGErrorSuccess), @"mainDisplayId": @(CGMainDisplayID()) }) UTF8String];
    }

    if ([type isEqualToString:@"remove_virtual_display"]) {
      initVirtualDisplayStore();
      BOOL removeAll = ![cmd[@"displayId"] respondsToSelector:@selector(unsignedIntValue)];
      unsigned int removedDid = removeAll ? 0 : [cmd[@"displayId"] unsignedIntValue];
      if (gMirrorMaster != 0 && (removeAll || removedDid == gMirrorMaster)) {
        // Give the physical displays their own desktop back before the master disappears.
        std::vector<CGDirectDisplayID> undone;
        configureMirrorsOfVirtualDisplay(gMirrorMaster, false, &undone);
        gMirroredDisplays.clear();
        gMirrorMaster = 0;
      }
      if (!removeAll) {
        [gVirtualDisplays removeObjectForKey:@(removedDid)];
      } else {
        [gVirtualDisplays removeAllObjects];
      }
      return [toJsonString(@{ @"ok": @YES, @"virtualCount": @(gVirtualDisplays.count) }) UTF8String];
    }

    if ([type isEqualToString:@"check_input_monitoring"]) {
      BOOL granted = NO;
      BOOL denied = NO;
      if (@available(macOS 10.15, *)) {
        IOHIDAccessType access = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent);
        granted = (access == kIOHIDAccessTypeGranted);
        denied = (access == kIOHIDAccessTypeDenied);
      } else {
        granted = AXIsProcessTrusted();
      }
      return [toJsonString(@{
        @"ok": @YES,
        @"granted": @(granted),
        @"denied": @(denied)
      }) UTF8String];
    }

    if ([type isEqualToString:@"request_mac_permissions"]) {
      NSString* target = [cmd[@"target"] isKindOfClass:[NSString class]] ? cmd[@"target"] : @"all";
      BOOL doAll = [target isEqualToString:@"all"];
      BOOL screenGranted = NO;
      BOOL axGranted = NO;
      BOOL inputGranted = NO;

      if (doAll || [target isEqualToString:@"screenRecording"]) {
        if (@available(macOS 10.15, *)) {
          screenGranted = CGPreflightScreenCaptureAccess();
          if (!screenGranted) {
            screenGranted = CGRequestScreenCaptureAccess();
          }
        }
      }
      if (doAll || [target isEqualToString:@"accessibility"]) {
        NSDictionary* opts = @{ (__bridge id)kAXTrustedCheckOptionPrompt: @YES };
        axGranted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
      } else {
        axGranted = AXIsProcessTrusted();
      }
      if (doAll || [target isEqualToString:@"inputMonitoring"]) {
        if (@available(macOS 10.15, *)) {
          IOHIDAccessType access = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent);
          inputGranted = (access == kIOHIDAccessTypeGranted);
          if (!inputGranted) {
            inputGranted = IOHIDRequestAccess(kIOHIDRequestTypeListenEvent);
          }
        } else {
          inputGranted = axGranted;
        }
      }

      return [toJsonString(@{
        @"ok": @YES,
        @"screenRecording": screenGranted ? @"granted" : @"denied",
        @"accessibility": axGranted ? @"granted" : @"denied",
        @"inputMonitoring": inputGranted ? @"granted" : @"denied"
      }) UTF8String];
    }

    if ([type isEqualToString:@"focus_window"]) {
      int pid = [cmd[@"pid"] respondsToSelector:@selector(intValue)] ? [cmd[@"pid"] intValue] : 0;
      NSString* appName = [cmd[@"appName"] isKindOfClass:[NSString class]] ? cmd[@"appName"] : @"";
      NSRunningApplication* targetApp = nil;
      if (pid > 0) {
        targetApp = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
      }
      if (!targetApp && appName.length > 0) {
        for (NSRunningApplication* app in [[NSWorkspace sharedWorkspace] runningApplications]) {
          if ([[app localizedName] isEqualToString:appName]) {
            targetApp = app;
            break;
          }
        }
      }
      BOOL focused = NO;
      if (targetApp) {
        focused = [targetApp activateWithOptions:NSApplicationActivateIgnoringOtherApps];
      }
      return [toJsonString(@{
        @"ok": @(focused),
        @"focused": @(focused),
        @"pid": @(targetApp ? targetApp.processIdentifier : pid),
        @"trusted": @(trusted)
      }) UTF8String];
    }

    if ([type isEqualToString:@"window_point_input"]) {
      int pid = [cmd[@"pid"] respondsToSelector:@selector(intValue)] ? [cmd[@"pid"] intValue] : 0;
      double winX = [cmd[@"winX"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"winX"] doubleValue] : 0.0;
      double winY = [cmd[@"winY"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"winY"] doubleValue] : 0.0;
      double winW = [cmd[@"winW"] respondsToSelector:@selector(doubleValue)] ? std::max(1.0, [cmd[@"winW"] doubleValue]) : 1280.0;
      double winH = [cmd[@"winH"] respondsToSelector:@selector(doubleValue)] ? std::max(1.0, [cmd[@"winH"] doubleValue]) : 800.0;
      double nx = [cmd[@"nx"] respondsToSelector:@selector(doubleValue)] ? std::min(1.0, std::max(0.0, [cmd[@"nx"] doubleValue])) : 0.5;
      double ny = [cmd[@"ny"] respondsToSelector:@selector(doubleValue)] ? std::min(1.0, std::max(0.0, [cmd[@"ny"] doubleValue])) : 0.5;
      NSString* kind = [cmd[@"kind"] isKindOfClass:[NSString class]] ? cmd[@"kind"] : @"mouse_move";
      CGPoint pt = CGPointMake(winX + nx * winW, winY + ny * winH);

      auto ensureFocus = [&]() {
        if (pid > 0) {
          NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
          if (app && !app.isActive) {
            [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
          }
        }
      };

      if ([kind isEqualToString:@"mouse_move"]) {
        NSString* dragging = [cmd[@"dragging"] isKindOfClass:[NSString class]] ? [cmd[@"dragging"] lowercaseString] : @"";
        CGEventType evType = kCGEventMouseMoved;
        CGMouseButton btn = kCGMouseButtonLeft;
        if ([dragging isEqualToString:@"left"]) { evType = kCGEventLeftMouseDragged; btn = kCGMouseButtonLeft; }
        else if ([dragging isEqualToString:@"right"]) { evType = kCGEventRightMouseDragged; btn = kCGMouseButtonRight; }
        CGEventRef ev = CGEventCreateMouseEvent(nullptr, evType, pt, btn);
        if (ev) {
          CGEventPost(kCGHIDEventTap, ev);
          CFRelease(ev);
        }
        return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
      }

      if ([kind isEqualToString:@"mouse_down"] || [kind isEqualToString:@"mouse_up"]) {
        BOOL isDown = [kind isEqualToString:@"mouse_down"];
        if (isDown) ensureFocus();
        NSString* btnStr = [cmd[@"button"] isKindOfClass:[NSString class]] ? [cmd[@"button"] lowercaseString] : @"left";
        CGMouseButton btn = [btnStr isEqualToString:@"right"] ? kCGMouseButtonRight : ([btnStr isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft);
        CGEventType evType = [btnStr isEqualToString:@"right"]
          ? (isDown ? kCGEventRightMouseDown : kCGEventRightMouseUp)
          : ([btnStr isEqualToString:@"middle"]
              ? (isDown ? kCGEventOtherMouseDown : kCGEventOtherMouseUp)
              : (isDown ? kCGEventLeftMouseDown : kCGEventLeftMouseUp));
        if (isDown) {
          CGEventRef moveEv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
          if (moveEv) { CGEventPost(kCGHIDEventTap, moveEv); CFRelease(moveEv); }
        }
        CGEventRef ev = CGEventCreateMouseEvent(nullptr, evType, pt, btn);
        if (ev) {
          if ([btnStr isEqualToString:@"middle"]) CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, 2);
          CGEventPost(kCGHIDEventTap, ev);
          CFRelease(ev);
        }
        return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
      }

      if ([kind isEqualToString:@"mouse_wheel"]) {
        int32_t dy = [cmd[@"dy"] respondsToSelector:@selector(intValue)] ? [cmd[@"dy"] intValue] : 0;
        int32_t dx = [cmd[@"dx"] respondsToSelector:@selector(intValue)] ? [cmd[@"dx"] intValue] : 0;
        CGEventRef mv = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
        if (mv) { CGEventPost(kCGHIDEventTap, mv); CFRelease(mv); }
        CGEventRef ev = CGEventCreateScrollWheelEvent(nullptr, kCGScrollEventUnitPixel, 2, dy, dx);
        if (ev) {
          CGEventSetLocation(ev, pt);
          CGEventPost(kCGHIDEventTap, ev);
          CFRelease(ev);
        }
        return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
      }

      if ([kind isEqualToString:@"key_event"]) {
        ensureFocus();
        NSString* codeStr = [cmd[@"code"] isKindOfClass:[NSString class]] ? cmd[@"code"] : @"";
        int vk = keyCodeFromDOM(codeStr);
        if (vk >= 0) {
          NSString* action = [cmd[@"action"] isKindOfClass:[NSString class]] ? cmd[@"action"] : @"down";
          bool down = ![action isEqualToString:@"up"];
          NSArray* mods = [cmd[@"modifiers"] isKindOfClass:[NSArray class]] ? cmd[@"modifiers"] : @[];
          postKey((CGKeyCode)vk, down, flagsFromArray(mods));
          return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
        }
        return [toJsonString(@{ @"ok": @NO, @"error": @"unsupported_key_code", @"trusted": @(trusted) }) UTF8String];
      }

      if ([kind isEqualToString:@"text_input"]) {
        ensureFocus();
        NSString* text = [cmd[@"text"] isKindOfClass:[NSString class]] ? cmd[@"text"] : @"";
        if (text.length > 0) {
          std::vector<UniChar> chars(text.length);
          [text getCharacters:chars.data() range:NSMakeRange(0, text.length)];
          CGEventRef down = CGEventCreateKeyboardEvent(nullptr, 0, true);
          CGEventRef up = CGEventCreateKeyboardEvent(nullptr, 0, false);
          if (down && up) {
            CGEventKeyboardSetUnicodeString(down, (UniCharCount)chars.size(), chars.data());
            CGEventKeyboardSetUnicodeString(up, (UniCharCount)chars.size(), chars.data());
            CGEventPost(kCGHIDEventTap, down);
            CGEventPost(kCGHIDEventTap, up);
          }
          if (down) CFRelease(down);
          if (up) CFRelease(up);
        }
        return [toJsonString(@{ @"ok": @YES, @"trusted": @(trusted) }) UTF8String];
      }

      return [toJsonString(@{ @"ok": @NO, @"error": @"unsupported_window_input_kind" }) UTF8String];
    }

    return "{\"ok\":false,\"error\":\"unknown_command\"}";
  }
}

static napi_value ExecuteCommand(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    napi_value out;
    napi_create_string_utf8(env, "{\"ok\":false,\"error\":\"missing_arg\"}", NAPI_AUTO_LENGTH, &out);
    return out;
  }
  size_t strLen = 0;
  napi_get_value_string_utf8(env, args[0], nullptr, 0, &strLen);
  std::string input(strLen, '\0');
  napi_get_value_string_utf8(env, args[0], input.data(), strLen + 1, &strLen);
  std::string result = runCommandJson(input);
  napi_value out;
  napi_create_string_utf8(env, result.c_str(), result.size(), &out);
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "executeCommand", NAPI_AUTO_LENGTH, ExecuteCommand, nullptr, &fn);
  napi_set_named_property(env, exports, "executeCommand", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
