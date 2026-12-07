import PolarisCore
import SwiftUI

@main
struct PolarisApp: App {
  @State private var controller = SessionController()

  var body: some Scene {
    WindowGroup {
      RootView(controller: controller)
        .preferredColorScheme(.dark)
    }
  }
}

struct RootView: View {
  @Bindable var controller: SessionController

  var body: some View {
    ZStack {
      // `-demoSession` (simulator screenshots only): open the session screen with no host connected.
      if controller.phase == .live || ProcessInfo.processInfo.arguments.contains("-demoSession") {
        SessionView(controller: controller)
          .transition(.opacity)
      } else {
        ConnectView(controller: controller)
          .transition(.opacity)
      }
    }
    .animation(.smooth, value: controller.phase == .live)
  }
}

// MARK: - Connect

struct ConnectView: View {
  @Bindable var controller: SessionController
  @AppStorage("lastAddress") private var address = ""
  @State private var pairCode = ""
  @State private var showScanner = false
  @Namespace private var glass

  private var busy: Bool { if case .working = controller.phase { return true } else { return false } }

  var body: some View {
    GeometryReader { geo in
      ZStack {
        LinearGradient(colors: [.indigo.opacity(0.55), .black, .teal.opacity(0.35)], startPoint: .topLeading, endPoint: .bottomTrailing)
          .ignoresSafeArea()

        VStack(spacing: 22) {
          Spacer()
          Image(systemName: "sparkle")
            .font(.system(size: 44, weight: .semibold))
            .symbolEffect(.pulse, isActive: busy)
          Text("Polaris").font(.largeTitle.bold())
          Text("连接你的电脑").foregroundStyle(.secondary)

          GlassEffectContainer(spacing: 14) {
            VStack(spacing: 12) {
              field("电脑地址，如 192.168.1.20", text: $address, icon: "desktopcomputer")
                .keyboardType(.numbersAndPunctuation)
              field("配对码（首次连接）", text: $pairCode, icon: "key.horizontal")
                .textInputAutocapitalization(.characters)
            }
            .padding(16)
            .glassEffect(.regular, in: .rect(cornerRadius: 28))
            .glassEffectID("form", in: glass)
          }
          .padding(.horizontal, 24)

          Button {
            Task {
              await controller.connect(
                address: address.trimmingCharacters(in: .whitespaces), pairCode: pairCode,
                screen: UIScreen.main, viewSize: geo.size)
              if controller.phase == .live { pairCode = "" }
            }
          } label: {
            Label(busyText ?? "连接", systemImage: busy ? "hourglass" : "arrow.right.circle.fill")
              .font(.headline)
              .frame(maxWidth: .infinity)
              .padding(.vertical, 6)
          }
          .buttonStyle(.glassProminent)
          .disabled(address.isEmpty || busy)
          .padding(.horizontal, 24)

          Button { showScanner = true } label: {
            Label("扫码配对", systemImage: "qrcode.viewfinder")
              .font(.headline)
              .frame(maxWidth: .infinity)
              .padding(.vertical, 6)
          }
          .buttonStyle(.glass)
          .disabled(busy)
          .padding(.horizontal, 24)

          Picker("画面", selection: $controller.videoPath) {
            ForEach(SessionController.VideoPath.allCases) { Text($0.rawValue).tag($0) }
          }
          .pickerStyle(.segmented)
          .padding(.horizontal, 48)

          if case .failed(let msg) = controller.phase {
            Text(msg)
              .font(.footnote)
              .foregroundStyle(.red)
              .multilineTextAlignment(.center)
              .padding(12)
              .glassEffect(.regular.tint(.red.opacity(0.25)), in: .rect(cornerRadius: 16))
              .padding(.horizontal, 24)
          }
          Spacer()
          Text("首次连接：在电脑的 Polaris 里打开 设置 → 组网与连接 → 生成配对码 / 二维码，然后扫码或输入。")
            .font(.caption)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 32)
            .padding(.bottom, 12)
        }
      }
      .task { await autoConnect(geo.size) }
      .sheet(isPresented: $showScanner) {
        PairScannerSheet { link in Task { await connect(link, size: geo.size) } }
      }
      // The system Camera app opens polaris-pair:// links here too.
      .onOpenURL { url in
        guard let link = PairLink.parse(url.absoluteString), !link.host.isEmpty, !busy else { return }
        Task { await connect(link, size: geo.size) }
      }
    }
  }

  private func connect(_ link: PairLink, size: CGSize) async {
    address = link.address
    pairCode = link.code
    await controller.connect(address: address, pairCode: pairCode, screen: UIScreen.main, viewSize: size)
    if controller.phase == .live { pairCode = "" }
  }

  /// `-autoConnect <address> [-pairCode <code>]` (simulator testing only): fills the form and connects on launch.
  private func autoConnect(_ size: CGSize) async {
    let a = ProcessInfo.processInfo.arguments
    guard let i = a.firstIndex(of: "-autoConnect"), i + 1 < a.count else { return }
    address = a[i + 1]
    if let j = a.firstIndex(of: "-pairCode"), j + 1 < a.count { pairCode = a[j + 1] }
    await controller.connect(address: address, pairCode: pairCode, screen: UIScreen.main, viewSize: size)
  }

  private var busyText: String? { if case .working(let s) = controller.phase { return s } else { return nil } }

  private func field(_ title: String, text: Binding<String>, icon: String) -> some View {
    HStack(spacing: 10) {
      Image(systemName: icon).foregroundStyle(.secondary).frame(width: 22)
      TextField(title, text: text)
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .background(.white.opacity(0.06), in: .rect(cornerRadius: 16))
  }
}

// MARK: - Session

struct SessionView: View {
  @Bindable var controller: SessionController
  @State private var keyboardShown = false
  @State private var barExpanded = true
  @State private var comboShown = false
  @State private var showStats = false
  @State private var modeNote: String?
  @Namespace private var glass

  var body: some View {
    ZStack {
      RemoteSurface(controller: controller, keyboardShown: $keyboardShown)
        .ignoresSafeArea()

      if let c = controller.cursor {
        GeometryReader { geo in
          cursorView(at: contentPoint(c, in: geo.size))
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
      }

      VStack(spacing: 8) {
        if case .session(let code) = controller.identity {
          Label("首次连接，核对电脑上的验证码 \(code)", systemImage: "checkmark.shield")
            .font(.footnote.weight(.medium))
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .glassEffect(.regular.tint(.yellow.opacity(0.2)), in: .capsule)
        }
        if controller.videoSize == .zero {
          // Until the first frame: what the link is doing, so a black screen explains itself.
          Text(
            controller.activeVideoPath == .native
              ? "直连：\(controller.peerState) · 原生 HEVC · 等待画面…"
              : "直连：\(controller.peerState) · 视频轨：\(controller.videoTrack == nil ? "未收到" : "已收到") · 等待画面…")
            .font(.caption.monospaced())
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .glassEffect(.regular, in: .capsule)
        }
        if let note = controller.reshapeNote {
          Label(note, systemImage: "rectangle.portrait.rotate")
            .font(.caption)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .glassEffect(.regular, in: .capsule)
        }
        if let modeNote {
          Text(modeNote)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .glassEffect(.regular, in: .capsule)
            .transition(.opacity)
        }
        if showStats, !controller.stats.isEmpty {
          Text(controller.stats).font(.caption.monospacedDigit()).padding(8).glassEffect(.regular, in: .capsule)
        }
        Spacer()
      }
      .padding(.top, 8)

      if controller.inputMode == .mouse, controller.showMouseButtons {
        // Bottom right, above the host's Dock.
        MouseButtons { controller.virtualButton($0, down: $1) }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
        .padding(.trailing, 16)
        .padding(.bottom, (keyboardShown ? 60 : 76) + (comboVisible ? 52 : 0))
      }

      // Combo keys sit right above the toolbar: all controls stay together at the bottom.
      VStack(spacing: 8) {
        if comboVisible { comboBar.transition(.move(edge: .bottom).combined(with: .opacity)) }
        controlBar
      }
      .frame(maxHeight: .infinity, alignment: .bottom)
      .padding(.bottom, keyboardShown ? 4 : 12)
      .animation(.snappy, value: comboVisible)
    }
    .persistentSystemOverlays(.hidden)
    .statusBarHidden()
    .onAppear {
      // `-demoPanel` (simulator screenshots only): open the combo bar.
      if ProcessInfo.processInfo.arguments.contains("-demoPanel") { comboShown = true }
    }
  }

  /// Normalised screen point → view point (the cursor's hotspot), with the local pinch zoom.
  private func contentPoint(_ p: CGPoint, in size: CGSize) -> CGPoint {
    _ = (controller.zoom, controller.zoomCenter, controller.videoSize)  // observed: redraw on zoom / resize
    return controller.trackpad.viewPoint(p)
  }

  /// The host's own cursor shape when the native stream leaves it out; a plain arrow otherwise.
  @ViewBuilder private func cursorView(at hot: CGPoint) -> some View {
    if controller.activeVideoPath == .native, let hc = controller.hostCursor, let img = hc.image {
      if hc.visible {
        // Host points shown 1:1 in phone points: a normal-sized cursor, not scaled down with the screen.
        Image(uiImage: img)
          .resizable()
          .interpolation(.high)
          .frame(width: hc.size.width, height: hc.size.height)
          .position(x: hot.x - hc.hotspot.x + hc.size.width / 2, y: hot.y - hc.hotspot.y + hc.size.height / 2)
      }
    } else {
      // The arrow image's tip sits ~(6, 9) pt from its centre.
      Image(systemName: "cursorarrow")
        .font(.system(size: 20, weight: .semibold))
        .foregroundStyle(.white)
        .shadow(radius: 2)
        .position(x: hot.x + 6, y: hot.y + 9)
    }
  }

  private var comboVisible: Bool { comboShown || keyboardShown }

  // MARK: Toolbar

  private var controlBar: some View {
    GlassEffectContainer(spacing: 10) {
      HStack(spacing: 10) {
        Button { withAnimation(.bouncy) { barExpanded.toggle() } } label: {
          Image(systemName: barExpanded ? "chevron.down" : "ellipsis")
        }
        .buttonStyle(.glass)
        .glassEffectID("toggle", in: glass)

        if barExpanded {
          Button {
            controller.inputMode = controller.inputMode == .mouse ? .touch : .mouse
            flash(controller.inputMode == .mouse ? "鼠标模式：滑动移动指针，点按左键，长按右键" : "触屏模式：点哪按哪，拖动拖拽，长按右键")
          } label: {
            Image(systemName: controller.inputMode == .mouse ? "computermouse" : "hand.point.up.left")
          }
          .buttonStyle(.glass)
          .glassEffectID("mode", in: glass)
          .accessibilityLabel(controller.inputMode == .mouse ? "鼠标模式，切换到触屏" : "触屏模式，切换到鼠标")

          Button { keyboardShown.toggle() } label: { Image(systemName: keyboardShown ? "keyboard.chevron.compact.down" : "keyboard") }
            .buttonStyle(.glass)
            .glassEffectID("kbd", in: glass)

          Group {
            if comboShown {
              Button { comboShown = false; controller.latchedModifiers = [] } label: { Image(systemName: "command") }
                .buttonStyle(.glassProminent)
            } else {
              Button { comboShown = true } label: { Image(systemName: "command") }
                .buttonStyle(.glass)
            }
          }
          .glassEffectID("keys", in: glass)
          .accessibilityLabel("组合键")

          Menu {
            if controller.hasVirtualDisplay {
              Picker("显示大小", selection: $controller.displaySize) {
                ForEach(DisplaySize.allCases) { Text($0.title).tag($0) }
              }
            }
            if controller.activeVideoPath == .native {
              Picker("帧率", selection: $controller.frameRate) {
                ForEach(SessionController.frameRates, id: \.self) { Text("\($0) 帧").tag($0) }
              }
            }
            Toggle("屏幕左右键", isOn: $controller.showMouseButtons)
            Toggle("性能信息", isOn: $showStats)
          } label: { Image(systemName: "slider.horizontal.3") }
            .buttonStyle(.glass)
            .glassEffectID("size", in: glass)

          Button(role: .destructive) { Task { await controller.disconnect() } } label: { Image(systemName: "xmark") }
            .buttonStyle(.glass)
            .tint(.red)
            .glassEffectID("close", in: glass)
        }
      }
      .font(.title3)
    }
  }

  private func flash(_ text: String) {
    withAnimation { modeNote = text }
    Task {
      try? await Task.sleep(for: .seconds(1.8))
      withAnimation { if modeNote == text { modeNote = nil } }
    }
  }

  // MARK: Combo keys

  private struct Shortcut: Identifiable {
    let title: String
    let code: String
    let mods: [String]
    var id: String { title }
  }

  /// Modifiers in host terms ("meta" is ⌘ on a Mac and Ctrl on Windows, via KeyCodes.modifiersForHost).
  private var modifierKeys: [(label: String, mod: String)] {
    controller.hostOS == "macos"
      ? [("⌘", "meta"), ("⌥", "alt"), ("⌃", "ctrl"), ("⇧", "shift")]
      : [("Ctrl", "meta"), ("Alt", "alt"), ("Win", "ctrl"), ("Shift", "shift")]
  }

  private var shortcuts: [[Shortcut]] {
    let edit = [
      Shortcut(title: "复制", code: "KeyC", mods: ["meta"]), Shortcut(title: "粘贴", code: "KeyV", mods: ["meta"]),
      Shortcut(title: "剪切", code: "KeyX", mods: ["meta"]), Shortcut(title: "撤销", code: "KeyZ", mods: ["meta"]),
      Shortcut(title: "全选", code: "KeyA", mods: ["meta"]), Shortcut(title: "保存", code: "KeyS", mods: ["meta"]),
      Shortcut(title: "查找", code: "KeyF", mods: ["meta"]),
    ]
    if controller.hostOS == "macos" {
      return [
        edit + [Shortcut(title: "重做", code: "KeyZ", mods: ["meta", "shift"])],
        [
          Shortcut(title: "切换应用 ⌘Tab", code: "Tab", mods: ["meta"]),
          Shortcut(title: "聚焦搜索 ⌘空格", code: "Space", mods: ["meta"]),
          Shortcut(title: "调度中心 ⌃↑", code: "ArrowUp", mods: ["ctrl"]),
          Shortcut(title: "关闭窗口 ⌘W", code: "KeyW", mods: ["meta"]),
          Shortcut(title: "退出应用 ⌘Q", code: "KeyQ", mods: ["meta"]),
          Shortcut(title: "截图 ⇧⌘4", code: "Digit4", mods: ["meta", "shift"]),
          Shortcut(title: "强制退出 ⌥⌘Esc", code: "Escape", mods: ["meta", "alt"]),
          Shortcut(title: "锁屏 ⌃⌘Q", code: "KeyQ", mods: ["meta", "ctrl"]),
        ],
        [Shortcut(title: "Esc", code: "Escape", mods: []), Shortcut(title: "Tab", code: "Tab", mods: [])],
      ]
    }
    // Windows: "ctrl" here becomes the Win key on the host (see modifierKeys).
    return [
      edit + [Shortcut(title: "重做", code: "KeyY", mods: ["meta"])],
      [
        Shortcut(title: "切换窗口 Alt+Tab", code: "Tab", mods: ["alt"]),
        Shortcut(title: "任务视图 Win+Tab", code: "Tab", mods: ["ctrl"]),
        Shortcut(title: "显示桌面 Win+D", code: "KeyD", mods: ["ctrl"]),
        Shortcut(title: "关闭 Alt+F4", code: "F4", mods: ["alt"]),
        Shortcut(title: "截图 Win+Shift+S", code: "KeyS", mods: ["ctrl", "shift"]),
        Shortcut(title: "任务管理器", code: "Escape", mods: ["meta", "shift"]),
        Shortcut(title: "锁屏 Win+L", code: "KeyL", mods: ["ctrl"]),
      ],
      [Shortcut(title: "Esc", code: "Escape", mods: []), Shortcut(title: "Tab", code: "Tab", mods: [])],
    ]
  }

  /// Sticky modifiers (tap ⌘ then a key or a click → ⌘-combo) plus a list of common shortcuts.
  private var comboBar: some View {
    HStack(spacing: 4) {
      ForEach(modifierKeys, id: \.mod) { k in
        let on = controller.latchedModifiers.contains(k.mod)
        Button { controller.toggleLatch(k.mod) } label: {
          Text(k.label)
            .font(.system(size: k.label.count > 1 ? 13 : 17, weight: .medium))
            .frame(minWidth: 36, minHeight: 36)
            .padding(.horizontal, k.label.count > 1 ? 4 : 0)
            .foregroundStyle(on ? .black : .white)
            .background(on ? .white : .clear, in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
      }
      Divider().frame(height: 22).overlay(.white.opacity(0.3))
      Menu {
        ForEach(Array(shortcuts.enumerated()), id: \.offset) { _, group in
          Section {
            ForEach(group) { sc in Button(sc.title) { controller.tapKey(code: sc.code, modifiers: sc.mods) } }
          }
        }
      } label: {
        Image(systemName: "list.bullet").font(.system(size: 16, weight: .medium)).frame(width: 36, height: 36).contentShape(.circle)
      }
      .accessibilityLabel("常用组合键")
      if comboShown {
        Button { comboShown = false; controller.latchedModifiers = [] } label: {
          Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).frame(width: 30, height: 36).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("关闭组合键")
      }
    }
    .foregroundStyle(.white)
    .padding(.horizontal, 6)
    .glassEffect(.regular, in: .capsule)
  }
}

/// Apple-style mouse outline in a 40×60 box: body, the line between the buttons, the line under them.
private struct MouseGlyph: Shape {
  static func body(in r: CGRect) -> Path {
    let sx = r.width / 40, sy = r.height / 60
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * sx, y: r.minY + y * sy) }
    var path = Path()
    path.move(to: p(20, 3))
    path.addCurve(to: p(36, 22), control1: p(30.5, 3), control2: p(36, 10.5))
    path.addLine(to: p(36, 41))
    path.addCurve(to: p(20, 57), control1: p(36, 52), control2: p(29.5, 57))
    path.addCurve(to: p(4, 41), control1: p(10.5, 57), control2: p(4, 52))
    path.addLine(to: p(4, 22))
    path.addCurve(to: p(20, 3), control1: p(4, 10.5), control2: p(9.5, 3))
    path.closeSubpath()
    return path
  }

  static let buttonLine: CGFloat = 24

  func path(in r: CGRect) -> Path {
    var path = Self.body(in: r)
    let sx = r.width / 40, sy = r.height / 60
    path.move(to: CGPoint(x: r.minX + 20 * sx, y: r.minY + 3 * sy))
    path.addLine(to: CGPoint(x: r.minX + 20 * sx, y: r.minY + Self.buttonLine * sy))
    path.move(to: CGPoint(x: r.minX + 4.6 * sx, y: r.minY + Self.buttonLine * sy))
    path.addLine(to: CGPoint(x: r.minX + 35.4 * sx, y: r.minY + Self.buttonLine * sy))
    return path
  }
}

/// The filled button half (left or right) of `MouseGlyph`.
private struct MouseButtonFill: Shape {
  let button: InputMessage.Button
  func path(in r: CGRect) -> Path {
    // The body's top corner curve on that side, down to the line under the buttons, back to the middle.
    let sx = r.width / 40, sy = r.height / 60
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: r.minX + (button == .left ? x : 40 - x) * sx, y: r.minY + y * sy)
    }
    var path = Path()
    path.move(to: p(20, 3))
    path.addCurve(to: p(4, 22), control1: p(9.5, 3), control2: p(4, 10.5))
    path.addLine(to: p(4, MouseGlyph.buttonLine))
    path.addLine(to: p(20, MouseGlyph.buttonLine))
    path.closeSubpath()
    return path
  }
}

/// On-screen mouse buttons: two round glass buttons, each a whole mouse with its button filled. Down and up are
/// sent separately, so holding left while sliding a finger on the screen drags. Pressed: white with a dark mouse.
private struct MouseButtons: View {
  let onChange: (InputMessage.Button, Bool) -> Void
  @State private var pressed: InputMessage.Button?

  var body: some View {
    HStack(spacing: 8) {
      key(.left)
      key(.right)
    }
  }

  private func key(_ button: InputMessage.Button) -> some View {
    let on = pressed == button
    let ink: Color = on ? .black.opacity(0.85) : .white
    return ZStack {
      MouseButtonFill(button: button).fill(ink)
      MouseGlyph().stroke(ink, style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
    }
    .frame(width: 17, height: 26)
    .frame(width: 44, height: 44)
    .background(on ? .white.opacity(0.85) : .clear, in: .circle)
    .glassEffect(.regular, in: .circle)
    .scaleEffect(on ? 0.93 : 1)
    .animation(.snappy(duration: 0.1), value: on)
    .contentShape(.circle)
    .gesture(
      DragGesture(minimumDistance: 0)
        .onChanged { _ in
          if pressed == nil {
            pressed = button
            onChange(button, true)
          }
        }
        .onEnded { _ in
          if pressed == button {
            pressed = nil
            onChange(button, false)
          }
        })
    .accessibilityLabel(button == .left ? "左键" : "右键")
    .accessibilityAddTraits(.isButton)
  }
}
