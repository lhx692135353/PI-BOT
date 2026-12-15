import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import LiveDesktopCore

struct HelperCommand: Decodable {
    let id: String?
    let op: String
    let display: Int?
    let maxLongSide: Int?
    let excludeBundleIds: [String]?
    let force: Bool?
    let app: String?
    let query: String?
    let role: String?
    let limit: Int?
    let mode: String?
    let action: String?
    let ref: String?
    let x: Double?
    let y: Double?
    let x2: Double?
    let y2: Double?
    let button: Int?
    let key: String?
    let text: String?
    let direction: String?
    let steps: Int?
    let annotations: [GuideAnnotation]?
}

final class OutputWriter {
    private let lock = NSLock()

    func emit(_ dict: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? JSONSerialization.data(withJSONObject: dict) else { return }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }
}

final class HelperRuntime {
    private let writer = OutputWriter()
    private let capture = ScreenCaptureService()
    private let ax = AXElementService()
    private let executor = ActionExecutor()
    private var monitor: InputMonitor?
    private var overlay: GuideOverlayController?
    private var lastMapping: DisplayMapping?

    func start() {
        Task { @MainActor [self] in
            self.overlay = GuideOverlayController()
            let mon = InputMonitor { [weak self] in
                self?.writer.emit([
                    "event": "double_esc",
                    "timestampMs": Int64(Date().timeIntervalSince1970 * 1000),
                ])
            }
            _ = mon.start()
            self.monitor = mon
            self.writer.emit(["event": "ready", "version": 1])
        }

        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let cmd = try? JSONDecoder().decode(HelperCommand.self, from: data) else {
                    self.writer.emit(["ok": false, "error": "无法解析 JSONL 指令"])
                    continue
                }
                let sem = DispatchSemaphore(value: 0)
                Task {
                    await self.handle(cmd)
                    sem.signal()
                }
                sem.wait()
            }
            exit(0)
        }
    }

    private func handle(_ cmd: HelperCommand) async {
        let id = cmd.id ?? ""
        do {
            switch cmd.op {
            case "ping":
                writer.emit(["id": id, "ok": true, "pong": true])

            case "status":
                let screenGranted = CGPreflightScreenCaptureAccess()
                let axGranted = AXIsProcessTrusted()
                let screens = capture.currentDisplays()
                let main = screens.first
                writer.emit([
                    "id": id,
                    "ok": true,
                    "available": screenGranted,
                    "inputAvailable": axGranted,
                    "screenRecording": screenGranted ? "granted" : "denied",
                    "accessibility": axGranted ? "granted" : "denied",
                    "displays": screens.count,
                    "width": Int(main?.frame.width ?? 0),
                    "height": Int(main?.frame.height ?? 0),
                    "persistent": true,
                    "features": ["screen_capture_kit", "ax_elements", "guide_overlay", "double_esc"],
                ])

            case "observe":
                let frame = try await capture.capture(
                    displayIndex: cmd.display ?? 0,
                    maxLongSide: cmd.maxLongSide ?? 1568,
                    excludeBundleIds: cmd.excludeBundleIds ?? [],
                    force: cmd.force ?? false
                )
                lastMapping = frame.mapping
                let snap = ax.inspect(targetAppName: cmd.app, mapping: frame.mapping, limit: cmd.limit ?? 100)
                let elementsJson = encodeElements(snap.elements)
                writer.emit([
                    "id": id,
                    "ok": true,
                    "changed": frame.changed,
                    "timestampMs": frame.timestampMs,
                    "fingerprint": frame.fingerprint,
                    "display": frame.mapping.display,
                    "width": frame.mapping.imageWidth,
                    "height": frame.mapping.imageHeight,
                    "logicalWidth": Int(frame.mapping.logicalWidth),
                    "logicalHeight": Int(frame.mapping.logicalHeight),
                    "originX": Int(frame.mapping.originX),
                    "originY": Int(frame.mapping.originY),
                    "app": snap.appName ?? "",
                    "bundleId": snap.bundleId ?? "",
                    "elements": elementsJson,
                    "imageBase64": frame.pngBase64,
                ])

            case "find":
                let matches = ax.find(
                    query: cmd.query ?? "",
                    role: cmd.role,
                    targetAppName: cmd.app,
                    mapping: lastMapping,
                    limit: cmd.limit ?? 8
                )
                writer.emit([
                    "id": id,
                    "ok": true,
                    "matches": encodeElements(matches),
                ])

            case "act":
                guard AXIsProcessTrusted() else {
                    throw NSError(domain: "LiveDesktop", code: 2, userInfo: [NSLocalizedDescriptionKey: "缺少 macOS 辅助功能权限"])
                }
                let mode = LiveDesktopMode(rawValue: cmd.mode ?? "drive") ?? .drive
                let action = cmd.action ?? "click"
                if mode == .guide || mode == .companion {
                    throw NSError(domain: "LiveDesktop", code: 20, userInfo: [NSLocalizedDescriptionKey: "当前模式（\(mode.rawValue)）禁止注入键鼠输入"])
                }

                var executedVia = "cg_event"
                switch action {
                case "open":
                    guard let targetApp = cmd.app, !targetApp.isEmpty else {
                        throw NSError(domain: "LiveDesktop", code: 21, userInfo: [NSLocalizedDescriptionKey: "缺少 app 参数"])
                    }
                    try executor.openApp(named: targetApp, background: mode == .background)
                    executedVia = "open"

                case "press_ref":
                    guard let ref = cmd.ref else {
                        throw NSError(domain: "LiveDesktop", code: 22, userInfo: [NSLocalizedDescriptionKey: "缺少 ref 参数"])
                    }
                    if ax.pressElement(ref: ref) {
                        executedVia = "ax_press"
                    } else if mode == .drive, let resolved = ax.resolve(ref: ref) {
                        let center = resolved.record.frame.center
                        executor.click(at: CGPoint(x: center.x, y: center.y))
                        executedVia = "cg_click_fallback"
                    } else {
                        throw NSError(domain: "LiveDesktop", code: 23, userInfo: [NSLocalizedDescriptionKey: "元素 \(ref) 无法通过后台 AX 操作，请切换到 drive 模式或重新观察"])
                    }

                case "focus_ref":
                    guard let ref = cmd.ref else {
                        throw NSError(domain: "LiveDesktop", code: 22, userInfo: [NSLocalizedDescriptionKey: "缺少 ref 参数"])
                    }
                    guard ax.focusElement(ref: ref) else {
                        throw NSError(domain: "LiveDesktop", code: 23, userInfo: [NSLocalizedDescriptionKey: "无法聚焦元素 \(ref)"])
                    }
                    executedVia = "ax_focus"

                case "type_ref":
                    guard let ref = cmd.ref, let text = cmd.text else {
                        throw NSError(domain: "LiveDesktop", code: 22, userInfo: [NSLocalizedDescriptionKey: "缺少 ref 或 text 参数"])
                    }
                    if ax.setElementText(ref: ref, text: text) {
                        executedVia = "ax_value"
                    } else if mode == .drive, let resolved = ax.resolve(ref: ref) {
                        let center = resolved.record.frame.center
                        executor.click(at: CGPoint(x: center.x, y: center.y))
                        usleep(30_000)
                        try executor.sendUnicodeText(text)
                        executedVia = "cg_type_fallback"
                    } else {
                        throw NSError(domain: "LiveDesktop", code: 23, userInfo: [NSLocalizedDescriptionKey: "元素 \(ref) 不支持后台写入文本"])
                    }

                case "move", "click", "double_click", "right_click", "drag", "scroll", "key", "text":
                    if mode == .background {
                        throw NSError(domain: "LiveDesktop", code: 24, userInfo: [NSLocalizedDescriptionKey: "background 模式仅允许元素级 AX 操作或后台打开应用，不接管前台指针"])
                    }
                    let pt = mapPoint(x: cmd.x, y: cmd.y)
                    switch action {
                    case "move":
                        executor.move(to: pt ?? .zero)
                    case "click":
                        executor.click(at: pt ?? .zero, right: cmd.button == 3, clicks: 1)
                    case "double_click":
                        executor.click(at: pt ?? .zero, right: false, clicks: 2)
                    case "right_click":
                        executor.click(at: pt ?? .zero, right: true, clicks: 1)
                    case "drag":
                        let endPt = mapPoint(x: cmd.x2, y: cmd.y2) ?? pt ?? .zero
                        executor.drag(from: pt ?? .zero, to: endPt, steps: cmd.steps ?? 12)
                    case "scroll":
                        executor.scroll(at: pt, direction: cmd.direction ?? "down", steps: cmd.steps ?? 5)
                    case "key":
                        guard let k = cmd.key, !k.isEmpty else {
                            throw NSError(domain: "LiveDesktop", code: 25, userInfo: [NSLocalizedDescriptionKey: "缺少 key 参数"])
                        }
                        try executor.sendKeyCombo(k)
                    case "text":
                        guard let t = cmd.text, !t.isEmpty else {
                            throw NSError(domain: "LiveDesktop", code: 25, userInfo: [NSLocalizedDescriptionKey: "缺少 text 参数"])
                        }
                        try executor.sendUnicodeText(t)
                    default:
                        break
                    }
                default:
                    throw NSError(domain: "LiveDesktop", code: 26, userInfo: [NSLocalizedDescriptionKey: "未知动作：\(action)"])
                }
                writer.emit(["id": id, "ok": true, "via": executedVia])

            case "guide":
                let anns = cmd.annotations ?? []
                let mapping = lastMapping
                await MainActor.run {
                    self.overlay?.show(annotations: anns, mapping: mapping)
                }
                writer.emit(["id": id, "ok": true, "count": anns.count])

            case "clear_overlay":
                await MainActor.run {
                    self.overlay?.clear()
                }
                writer.emit(["id": id, "ok": true])

            case "shutdown":
                writer.emit(["id": id, "ok": true])
                exit(0)

            default:
                writer.emit(["id": id, "ok": false, "error": "未知操作：\(cmd.op)"])
            }
        } catch {
            writer.emit(["id": id, "ok": false, "error": error.localizedDescription])
        }
    }

    private func mapPoint(x: Double?, y: Double?) -> CGPoint? {
        guard let x, let y else { return nil }
        if let m = lastMapping {
            let mapped = m.imageToScreen(x: x, y: y)
            return CGPoint(x: mapped.x, y: mapped.y)
        }
        return CGPoint(x: x, y: y)
    }

    private func encodeElements(_ items: [AXElementRecord]) -> [[String: Any]] {
        items.map { el in
            var d: [String: Any] = [
                "ref": el.ref,
                "role": el.role,
                "title": el.title,
                "enabled": el.enabled,
                "frame": ["x": el.frame.x, "y": el.frame.y, "width": el.frame.width, "height": el.frame.height],
                "pid": el.pid,
            ]
            if let v = el.value { d["value"] = v }
            if let app = el.appName { d["app"] = app }
            if let bid = el.appBundleId { d["bundleId"] = bid }
            if let img = el.imageFrame {
                d["imageFrame"] = ["x": img.x, "y": img.y, "width": img.width, "height": img.height]
            }
            return d
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let runtime = HelperRuntime()
runtime.start()
app.run()
