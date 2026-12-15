import AppKit
import CoreGraphics
import Foundation
import LiveDesktopCore

final class InputMonitor {
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var detector = DoubleEscDetector(windowMs: 1000)
    private let onDoubleEsc: () -> Void

    init(onDoubleEsc: @escaping () -> Void) {
        self.onDoubleEsc = onDoubleEsc
    }

    func start() -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo in
                guard type == .keyDown, let userInfo else { return Unmanaged.passUnretained(event) }
                let monitor = Unmanaged<InputMonitor>.fromOpaque(userInfo).takeUnretainedValue()
                let code = event.getIntegerValueField(.keyboardEventKeycode)
                if code == 53 {
                    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                    if monitor.detector.recordEsc(atMs: nowMs) {
                        monitor.onDoubleEsc()
                    }
                }
                return Unmanaged.passUnretained(event)
            },
            userInfo: refcon
        ) else {
            return false
        }
        eventTap = tap
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        runLoopSource = src
        if let src {
            CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
        return true
    }

    func stop() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let src = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes)
        }
        runLoopSource = nil
        eventTap = nil
    }
}

final class GuideOverlayView: NSView {
    var annotations: [GuideAnnotation] = [] {
        didSet { needsDisplay = true }
    }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()

        for ann in annotations {
            switch ann.kind {
            case .clear:
                continue
            case .point:
                guard let x = ann.x, let y = ann.y else { continue }
                let r: CGFloat = 12
                let rect = NSRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
                NSColor.systemBlue.withAlphaComponent(0.28).setFill()
                NSBezierPath(ovalIn: rect).fill()
                NSColor.systemBlue.setStroke()
                let stroke = NSBezierPath(ovalIn: rect)
                stroke.lineWidth = 3
                stroke.stroke()
                drawLabel(ann.label, at: NSPoint(x: x + 16, y: y - 10))
            case .circle:
                guard let x = ann.x, let y = ann.y else { continue }
                let r = CGFloat(max(10, ann.radius ?? 28))
                let rect = NSRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
                NSColor.systemOrange.withAlphaComponent(0.16).setFill()
                NSBezierPath(ovalIn: rect).fill()
                NSColor.systemOrange.setStroke()
                let stroke = NSBezierPath(ovalIn: rect)
                stroke.lineWidth = 3
                stroke.stroke()
                drawLabel(ann.label, at: NSPoint(x: x + r + 8, y: y - 10))
            case .highlight:
                guard let x = ann.x, let y = ann.y else { continue }
                let w = CGFloat(max(12, ann.width ?? 120))
                let h = CGFloat(max(12, ann.height ?? 40))
                let rect = NSRect(x: x, y: y, width: w, height: h)
                NSColor.systemYellow.withAlphaComponent(0.22).setFill()
                let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
                path.fill()
                NSColor.systemOrange.setStroke()
                path.lineWidth = 3
                path.stroke()
                drawLabel(ann.label, at: NSPoint(x: x, y: max(8, y - 28)))
            case .arrow:
                guard let x1 = ann.x, let y1 = ann.y, let x2 = ann.x2, let y2 = ann.y2 else { continue }
                let path = NSBezierPath()
                path.move(to: NSPoint(x: x1, y: y1))
                path.line(to: NSPoint(x: x2, y: y2))
                path.lineWidth = 3.5
                NSColor.systemRed.setStroke()
                path.stroke()
                let angle = atan2(y2 - y1, x2 - x1)
                let headLen: CGFloat = 14
                let a1 = angle + .pi * 0.82
                let a2 = angle - .pi * 0.82
                let head = NSBezierPath()
                head.move(to: NSPoint(x: x2, y: y2))
                head.line(to: NSPoint(x: x2 + Double(headLen) * cos(a1), y: y2 + Double(headLen) * sin(a1)))
                head.move(to: NSPoint(x: x2, y: y2))
                head.line(to: NSPoint(x: x2 + Double(headLen) * cos(a2), y: y2 + Double(headLen) * sin(a2)))
                head.lineWidth = 3.5
                head.stroke()
                drawLabel(ann.label, at: NSPoint(x: x1 + 8, y: y1 - 24))
            }
        }
    }

    private func drawLabel(_ text: String?, at pt: NSPoint) {
        guard let text, !text.isEmpty else { return }
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.white,
        ]
        let size = (text as NSString).size(withAttributes: attrs)
        let bg = NSRect(x: pt.x, y: pt.y, width: size.width + 16, height: size.height + 8)
        NSColor.black.withAlphaComponent(0.78).setFill()
        NSBezierPath(roundedRect: bg, xRadius: 6, yRadius: 6).fill()
        (text as NSString).draw(at: NSPoint(x: bg.minX + 8, y: bg.minY + 4), withAttributes: attrs)
    }
}

@MainActor
final class GuideOverlayController {
    private var window: NSWindow?
    private var view: GuideOverlayView?
    private var clearTask: Task<Void, Never>?

    func show(annotations: [GuideAnnotation], mapping: DisplayMapping?) {
        clearTask?.cancel()
        if annotations.isEmpty || annotations.allSatisfy({ $0.kind == .clear }) {
            clear()
            return
        }
        let screens = NSScreen.screens
        let idx = max(0, min(mapping?.display ?? 0, max(0, screens.count - 1)))
        guard let screen = screens.isEmpty ? NSScreen.main : screens[idx] else { return }

        if window == nil {
            let win = NSWindow(
                contentRect: screen.frame,
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            win.isOpaque = false
            win.backgroundColor = .clear
            win.level = .screenSaver
            win.ignoresMouseEvents = true
            win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
            let v = GuideOverlayView(frame: NSRect(origin: .zero, size: screen.frame.size))
            win.contentView = v
            window = win
            view = v
        } else {
            window?.setFrame(screen.frame, display: false)
            view?.frame = NSRect(origin: .zero, size: screen.frame.size)
        }

        let mapped: [GuideAnnotation] = annotations.map { ann in
            guard let mapping else { return ann }
            let sx = mapping.logicalWidth / Double(mapping.imageWidth)
            let sy = mapping.logicalHeight / Double(mapping.imageHeight)
            return GuideAnnotation(
                kind: ann.kind,
                x: ann.x.map { $0 * sx },
                y: ann.y.map { $0 * sy },
                x2: ann.x2.map { $0 * sx },
                y2: ann.y2.map { $0 * sy },
                width: ann.width.map { $0 * sx },
                height: ann.height.map { $0 * sy },
                radius: ann.radius.map { $0 * sx },
                label: ann.label,
                ttlMs: ann.ttlMs
            )
        }
        view?.annotations = mapped
        window?.orderFrontRegardless()

        let ttl = annotations.compactMap(\.ttlMs).max() ?? 6000
        if ttl > 0 {
            clearTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(ttl) * 1_000_000)
                if !Task.isCancelled {
                    self?.clear()
                }
            }
        }
    }

    func clear() {
        clearTask?.cancel()
        view?.annotations = []
        window?.orderOut(nil)
    }
}
