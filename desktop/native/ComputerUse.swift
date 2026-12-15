import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct Request: Decodable {
  let op: String
  let display: Int?
  let maxLongSide: Int?
  let outputPath: String?
  let type: String?
  let x: Double?
  let y: Double?
  let x2: Double?
  let y2: Double?
  let button: Int?
  let key: String?
  let text: String?
  let direction: String?
  let steps: Int?
  let promptPermission: Bool?
}

func reply(_ dict: [String: Any], code: Int32 = 0) -> Never {
  let data = try! JSONSerialization.data(withJSONObject: dict)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([10]))
  exit(code)
}

func screenList() -> [NSScreen] {
  let screens = NSScreen.screens
  return screens.isEmpty ? (NSScreen.main.map { [$0] } ?? []) : screens
}

func keyCode(for name: String) -> CGKeyCode? {
  switch name.lowercased() {
  case "return", "enter": return 36
  case "tab": return 48
  case "space": return 49
  case "backspace", "delete": return 51
  case "forwarddelete", "del": return 117
  case "escape", "esc": return 53
  case "left", "arrowleft": return 123
  case "right", "arrowright": return 124
  case "down", "arrowdown": return 125
  case "up", "arrowup": return 126
  case "home": return 115
  case "end": return 119
  case "pageup": return 116
  case "pagedown": return 121
  case "f1": return 122
  case "f2": return 120
  case "f3": return 99
  case "f4": return 118
  case "f5": return 96
  case "f6": return 97
  case "f7": return 98
  case "f8": return 100
  case "f9": return 101
  case "f10": return 109
  case "f11": return 103
  case "f12": return 111
  case "`", "~", "grave", "backquote": return 50
  case "a": return 0
  case "s": return 1
  case "d": return 2
  case "f": return 3
  case "h": return 4
  case "g": return 5
  case "z": return 6
  case "x": return 7
  case "c": return 8
  case "v": return 9
  case "b": return 11
  case "q": return 12
  case "w": return 13
  case "e": return 14
  case "r": return 15
  case "y": return 16
  case "t": return 17
  case "1": return 18
  case "2": return 19
  case "3": return 20
  case "4": return 21
  case "6": return 22
  case "5": return 23
  case "=": return 24
  case "9": return 25
  case "7": return 26
  case "-": return 27
  case "8": return 28
  case "0": return 29
  case "]": return 30
  case "o": return 31
  case "u": return 32
  case "[": return 33
  case "i": return 34
  case "p": return 35
  case "l": return 37
  case "j": return 38
  case "'": return 39
  case "k": return 40
  case ";": return 41
  case "\\": return 42
  case ",": return 43
  case "/": return 44
  case "n": return 45
  case "m": return 46
  case ".": return 47
  default: return nil
  }
}

func sendKeyCombo(_ combo: String) throws {
  let parts = combo.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
  guard let mainPart = parts.last else { return }
  var flags: CGEventFlags = []
  for mod in parts.dropLast() {
    switch mod.lowercased() {
    case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
    case "ctrl", "control": flags.insert(.maskControl)
    case "alt", "option", "opt": flags.insert(.maskAlternate)
    case "shift": flags.insert(.maskShift)
    default: break
    }
  }
  guard let code = keyCode(for: mainPart) else {
    throw NSError(domain: "ComputerUse", code: 10, userInfo: [NSLocalizedDescriptionKey: "不支持的按键：\(combo)"])
  }
  guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
    throw NSError(domain: "ComputerUse", code: 11, userInfo: [NSLocalizedDescriptionKey: "无法创建键盘事件"])
  }
  down.flags = flags
  up.flags = flags
  down.post(tap: .cghidEventTap)
  usleep(12_000)
  up.post(tap: .cghidEventTap)
}

func sendUnicodeText(_ text: String) throws {
  let utf16 = Array(text.utf16)
  var index = 0
  while index < utf16.count {
    let end = min(index + 16, utf16.count)
    var chunk = Array(utf16[index..<end])
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
      throw NSError(domain: "ComputerUse", code: 12, userInfo: [NSLocalizedDescriptionKey: "无法创建文本输入事件"])
    }
    down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
    up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
    down.post(tap: .cghidEventTap)
    usleep(8_000)
    up.post(tap: .cghidEventTap)
    index = end
  }
}

do {
  let raw = FileHandle.standardInput.readDataToEndOfFile()
  let req = try JSONDecoder().decode(Request.self, from: raw)

  switch req.op {
  case "status":
    let screenGranted = CGPreflightScreenCaptureAccess()
    let axGranted = AXIsProcessTrusted()
    let screens = screenList()
    let main = screens.first
    reply([
      "available": screenGranted,
      "inputAvailable": axGranted,
      "screenRecording": screenGranted ? "granted" : "denied",
      "accessibility": axGranted ? "granted" : "denied",
      "displays": screens.count,
      "width": Int(main?.frame.width ?? 0),
      "height": Int(main?.frame.height ?? 0),
    ])

  case "screenshot":
    if !CGPreflightScreenCaptureAccess() {
      if req.promptPermission == true {
        _ = CGRequestScreenCaptureAccess()
      }
      reply(["error": "缺少 macOS 屏幕录制权限，请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中允许 Pi Bot"], code: 2)
    }
    guard let outPath = req.outputPath, !outPath.isEmpty else {
      reply(["error": "缺少截图输出路径"], code: 1)
    }
    let screens = screenList()
    let displayIndex = max(0, min((req.display ?? 0), max(0, screens.count - 1)))
    let screen = screens.isEmpty ? nil : screens[displayIndex]
    let mainFrame = screens.first?.frame
    let frame = screen?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let mainHeight = Double(mainFrame?.height ?? frame.height)
    let logicalW = Int(frame.width)
    let logicalH = Int(frame.height)
    let originX = Int(Double(frame.origin.x).rounded())
    let bottomY = Double(frame.origin.y) + Double(frame.height)
    let originY = Int((mainHeight - bottomY).rounded())

    let tmpPath = outPath + ".raw.png"
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-D", String(displayIndex + 1), tmpPath]
    try proc.run()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0,
          let image = NSImage(contentsOfFile: tmpPath) else {
      try? FileManager.default.removeItem(atPath: tmpPath)
      reply(["error": "截屏失败，请检查屏幕录制权限"], code: 2)
    }
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }

    let maxSide = Double(max(320, req.maxLongSide ?? 1568))
    let longSide = Double(max(logicalW, logicalH))
    let ratio = longSide > maxSide ? (maxSide / longSide) : 1.0
    let outW = max(1, Int((Double(logicalW) * ratio).rounded()))
    let outH = max(1, Int((Double(logicalH) * ratio).rounded()))

    guard let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil,
      pixelsWide: outW,
      pixelsHigh: outH,
      bitsPerSample: 8,
      samplesPerPixel: 4,
      hasAlpha: true,
      isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0,
      bitsPerPixel: 0
    ) else {
      reply(["error": "无法编码截图"], code: 3)
    }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    image.draw(in: NSRect(x: 0, y: 0, width: outW, height: outH), from: .zero, operation: .copy, fraction: 1.0)
    NSGraphicsContext.restoreGraphicsState()

    guard let png = bitmap.representation(using: .png, properties: [:]) else {
      reply(["error": "PNG 编码失败"], code: 3)
    }
    try png.write(to: URL(fileURLWithPath: outPath), options: .atomic)
    reply([
      "ok": true,
      "path": outPath,
      "display": displayIndex,
      "originX": originX,
      "originY": originY,
      "logicalWidth": logicalW,
      "logicalHeight": logicalH,
      "width": outW,
      "height": outH,
    ])

  case "input":
    if !AXIsProcessTrusted() {
      let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      _ = AXIsProcessTrustedWithOptions(opts)
      reply(["error": "缺少 macOS 辅助功能权限，请在「系统设置 → 隐私与安全性 → 辅助功能」中允许 Pi Bot 控制电脑"], code: 2)
    }
    let kind = req.type ?? "click"
    let pt = CGPoint(x: req.x ?? 0, y: req.y ?? 0)

    switch kind {
    case "move":
      CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    case "click", "double_click", "right_click":
      let right = kind == "right_click" || req.button == 3
      let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
      let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
      let btn: CGMouseButton = right ? .right : .left
      CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
      usleep(10_000)
      let clicks = kind == "double_click" ? 2 : 1
      for clickNum in 1...clicks {
        let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn)
        let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(clickNum))
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(clickNum))
        down?.post(tap: .cghidEventTap)
        usleep(15_000)
        up?.post(tap: .cghidEventTap)
        if clickNum < clicks { usleep(30_000) }
      }
    case "drag":
      let endPt = CGPoint(x: req.x2 ?? pt.x, y: req.y2 ?? pt.y)
      let totalSteps = max(2, min(50, req.steps ?? 12))
      CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
      usleep(12_000)
      CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
      for i in 1...totalSteps {
        let t = Double(i) / Double(totalSteps)
        let cur = CGPoint(x: pt.x + (endPt.x - pt.x) * t, y: pt.y + (endPt.y - pt.y) * t)
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(12_000)
      }
      CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left)?.post(tap: .cghidEventTap)
    case "scroll":
      if req.x != nil && req.y != nil {
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(8_000)
      }
      let amount = Int32(max(1, min(50, req.steps ?? 5))) * 24
      let dir = (req.direction ?? "down").lowercased()
      let dy: Int32 = dir == "up" ? amount : dir == "down" ? -amount : 0
      let dx: Int32 = dir == "left" ? amount : dir == "right" ? -amount : 0
      CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)?.post(tap: .cghidEventTap)
    case "key":
      guard let k = req.key, !k.isEmpty else { reply(["error": "缺少 key 参数"], code: 1) }
      try sendKeyCombo(k)
    case "text":
      guard let t = req.text, !t.isEmpty else { reply(["error": "缺少 text 参数"], code: 1) }
      try sendUnicodeText(t)
    default:
      reply(["error": "未知输入动作：\(kind)"], code: 1)
    }
    reply(["ok": true])

  default:
    reply(["error": "未知操作：\(req.op)"], code: 1)
  }
} catch {
  reply(["error": error.localizedDescription], code: 1)
}
