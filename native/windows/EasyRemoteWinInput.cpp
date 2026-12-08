// EasyRemote / Polaris Windows Native Input Helper
// High-frequency NDJSON stdin/stdout injector using Win32 SendInput + SwitchInputDesktop + GetCursorInfo + Core Audio mute.

#ifndef _WIN32
#include <cstdio>
int main() {
  std::fprintf(stderr, "easyremote-win-input must be built and run on Windows.\n");
  return 1;
}
#else

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <mmdeviceapi.h>
#include <endpointvolume.h>
#include <wrl/client.h>

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

// Switch thread desktop so elevated helper can inject mouse/keyboard events on Lockscreen / UAC desktop.
void ensureInputDesktopAttached() {
  HDESK desk = OpenInputDesktop(0, FALSE, GENERIC_ALL);
  if (desk) {
    SetThreadDesktop(desk);
    CloseHandle(desk);
  }
}

void mapNormalizedToVirtualDesktop(double nx, double ny, LONG& outX, LONG& outY) {
  const double cx = std::max(0.0, std::min(1.0, nx));
  const double cy = std::max(0.0, std::min(1.0, ny));
  outX = static_cast<LONG>(std::llround(cx * 65535.0));
  outY = static_cast<LONG>(std::llround(cy * 65535.0));
}

WORD domCodeToVirtualKey(const std::string& code) {
  if (code.size() == 4 && code.rfind("Key", 0) == 0) {
    char ch = code[3];
    if (ch >= 'A' && ch <= 'Z') return static_cast<WORD>(ch);
  }
  if (code.size() == 6 && code.rfind("Digit", 0) == 0) {
    char d = code[5];
    if (d >= '0' && d <= '9') return static_cast<WORD>(d);
  }
  if (code == "Enter" || code == "NumpadEnter") return VK_RETURN;
  if (code == "Escape") return VK_ESCAPE;
  if (code == "Backspace") return VK_BACK;
  if (code == "Tab") return VK_TAB;
  if (code == "Space") return VK_SPACE;
  if (code == "ShiftLeft" || code == "ShiftRight") return VK_SHIFT;
  if (code == "ControlLeft" || code == "ControlRight") return VK_CONTROL;
  if (code == "AltLeft" || code == "AltRight") return VK_MENU;
  if (code == "MetaLeft") return VK_LWIN;
  if (code == "MetaRight") return VK_RWIN;
  if (code == "ArrowUp") return VK_UP;
  if (code == "ArrowDown") return VK_DOWN;
  if (code == "ArrowLeft") return VK_LEFT;
  if (code == "ArrowRight") return VK_RIGHT;
  if (code == "Delete") return VK_DELETE;
  if (code == "Home") return VK_HOME;
  if (code == "End") return VK_END;
  if (code == "PageUp") return VK_PRIOR;
  if (code == "PageDown") return VK_NEXT;
  return 0;
}

bool setSystemAudioMute(bool muted) {
  ComPtr<IMMDeviceEnumerator> enumerator;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)))) {
    return false;
  }
  ComPtr<IMMDevice> device;
  if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device))) {
    return false;
  }
  ComPtr<IAudioEndpointVolume> epVol;
  if (FAILED(device->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(epVol.GetAddressOf())))) {
    return false;
  }
  return SUCCEEDED(epVol->SetMute(muted ? TRUE : FALSE, nullptr));
}

bool isSystemCursorVisible() {
  CURSORINFO ci{};
  ci.cbSize = sizeof(CURSORINFO);
  if (!GetCursorInfo(&ci)) return true;
  return (ci.flags & CURSOR_SHOWING) != 0;
}

std::string jsonString(const std::string& line, const std::string& key) {
  const std::string needle = "\"" + key + "\":\"";
  size_t pos = line.find(needle);
  if (pos == std::string::npos) return "";
  pos += needle.size();
  size_t end = line.find('"', pos);
  return end == std::string::npos ? "" : line.substr(pos, end - pos);
}

double jsonDouble(const std::string& line, const std::string& key, double fallback) {
  const std::string needle = "\"" + key + "\":";
  size_t pos = line.find(needle);
  if (pos == std::string::npos) return fallback;
  pos += needle.size();
  char* endPtr = nullptr;
  double val = std::strtod(line.c_str() + pos, &endPtr);
  return endPtr == line.c_str() + pos ? fallback : val;
}

}  // namespace

int main() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  std::setvbuf(stdout, nullptr, _IONBF, 0);

  char buf[8192];
  while (std::fgets(buf, sizeof(buf), stdin)) {
    std::string line(buf);
    std::string type = jsonString(line, "type");
    double reqId = jsonDouble(line, "id", 0);

    ensureInputDesktopAttached();

    if (type == "mouse_move" || type == "mouse_down" || type == "mouse_up") {
      double nx = jsonDouble(line, "nx", 0.5);
      double ny = jsonDouble(line, "ny", 0.5);
      std::string btn = jsonString(line, "button");
      LONG dx = 0;
      LONG dy = 0;
      mapNormalizedToVirtualDesktop(nx, ny, dx, dy);

      INPUT inp{};
      inp.type = INPUT_MOUSE;
      inp.mi.dx = dx;
      inp.mi.dy = dy;
      inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      if (type == "mouse_down") {
        inp.mi.dwFlags |= (btn == "right" ? MOUSEEVENTF_RIGHTDOWN : btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
      } else if (type == "mouse_up") {
        inp.mi.dwFlags |= (btn == "right" ? MOUSEEVENTF_RIGHTUP : btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
      }
      UINT sent = SendInput(1, &inp, sizeof(INPUT));
      std::printf("{\"id\":%.0f,\"ok\":%s,\"trusted\":true}\n", reqId, sent > 0 ? "true" : "false");
    } else if (type == "mouse_wheel") {
      double dy = jsonDouble(line, "deltaY", 0.0);
      INPUT inp{};
      inp.type = INPUT_MOUSE;
      inp.mi.dwFlags = MOUSEEVENTF_WHEEL;
      inp.mi.mouseData = static_cast<DWORD>(-static_cast<LONG>(std::llround(dy)));
      UINT sent = SendInput(1, &inp, sizeof(INPUT));
      std::printf("{\"id\":%.0f,\"ok\":%s,\"trusted\":true}\n", reqId, sent > 0 ? "true" : "false");
    } else if (type == "key_event") {
      std::string code = jsonString(line, "code");
      std::string action = jsonString(line, "action");
      WORD vk = domCodeToVirtualKey(code);
      if (vk != 0) {
        INPUT inp{};
        inp.type = INPUT_KEYBOARD;
        inp.ki.wVk = vk;
        inp.ki.dwFlags = (action == "up") ? KEYEVENTF_KEYUP : 0;
        SendInput(1, &inp, sizeof(INPUT));
      }
      std::printf("{\"id\":%.0f,\"ok\":true,\"trusted\":true}\n", reqId);
    } else if (type == "text_input") {
      std::string text = jsonString(line, "text");
      int wlen = MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, nullptr, 0);
      if (wlen > 1) {
        std::vector<wchar_t> wide(static_cast<size_t>(wlen));
        MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, wide.data(), wlen);
        std::vector<INPUT> inputs;
        for (int i = 0; i < wlen - 1; ++i) {
          INPUT down{};
          down.type = INPUT_KEYBOARD;
          down.ki.wScan = static_cast<WORD>(wide[i]);
          down.ki.dwFlags = KEYEVENTF_UNICODE;
          inputs.push_back(down);

          INPUT up = down;
          up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
          inputs.push_back(up);
        }
        if (!inputs.empty()) {
          SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
        }
      }
      std::printf("{\"id\":%.0f,\"ok\":true,\"trusted\":true}\n", reqId);
    } else if (type == "get_cursor_state") {
      bool visible = isSystemCursorVisible();
      std::printf("{\"id\":%.0f,\"ok\":true,\"cursorVisible\":%s,\"trusted\":true}\n", reqId, visible ? "true" : "false");
    } else if (type == "set_audio_mute") {
      bool muted = line.find("\"muted\":true") != std::string::npos;
      bool ok = setSystemAudioMute(muted);
      std::printf("{\"id\":%.0f,\"ok\":%s,\"muted\":%s}\n", reqId, ok ? "true" : "false", muted ? "true" : "false");
    } else {
      std::printf("{\"id\":%.0f,\"ok\":true}\n", reqId);
    }
  }

  CoUninitialize();
  return 0;
}

#endif  // _WIN32
