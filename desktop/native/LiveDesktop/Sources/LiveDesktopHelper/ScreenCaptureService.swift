import AppKit
import CoreGraphics
import Foundation
import ImageIO
import LiveDesktopCore
import ScreenCaptureKit
import UniformTypeIdentifiers

struct CapturedFrame {
    let pngBase64: String
    let mapping: DisplayMapping
    let changed: Bool
    let timestampMs: Int64
    let fingerprint: String
}

final class ScreenCaptureService {
    private var gate = FrameGate(minChangedIntervalMs: 80)
    private var cachedFrame: CapturedFrame?

    func currentDisplays() -> [NSScreen] {
        let screens = NSScreen.screens
        return screens.isEmpty ? (NSScreen.main.map { [$0] } ?? []) : screens
    }

    func displayMapping(displayIndex: Int, outW: Int, outH: Int) -> DisplayMapping {
        let screens = currentDisplays()
        let idx = max(0, min(displayIndex, max(0, screens.count - 1)))
        let mainHeight = Double(screens.first?.frame.height ?? 900)
        let frame = screens.isEmpty ? NSRect(x: 0, y: 0, width: 1440, height: 900) : screens[idx].frame
        let originX = Double(frame.origin.x)
        let originY = mainHeight - (Double(frame.origin.y) + Double(frame.height))
        return DisplayMapping(
            display: idx,
            originX: originX,
            originY: originY,
            logicalWidth: Double(frame.width),
            logicalHeight: Double(frame.height),
            imageWidth: max(1, outW),
            imageHeight: max(1, outH)
        )
    }

    func capture(displayIndex: Int, maxLongSide: Int = 1568, excludeBundleIds: [String] = [], force: Bool = false) async throws -> CapturedFrame {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(
                domain: "LiveDesktop",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "缺少 macOS 屏幕录制权限，请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中允许 Pi Bot"]
            )
        }

        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard !content.displays.isEmpty else {
            throw NSError(domain: "LiveDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: "未检测到可用显示器"])
        }
        let idx = max(0, min(displayIndex, content.displays.count - 1))
        let display = content.displays[idx]
        let excludedApps = content.applications.filter { app in
            excludeBundleIds.contains(app.bundleIdentifier)
        }
        let filter = SCContentFilter(display: display, excludingApplications: excludedApps, exceptingWindows: [])

        let screens = currentDisplays()
        let matchedScreen = idx < screens.count ? screens[idx] : screens.first
        let logicalW = Double(matchedScreen?.frame.width ?? CGFloat(display.width))
        let logicalH = Double(matchedScreen?.frame.height ?? CGFloat(display.height))
        let maxSide = Double(max(320, maxLongSide))
        let longSide = max(logicalW, logicalH)
        let ratio = longSide > maxSide ? (maxSide / longSide) : 1.0
        let outW = max(1, Int((logicalW * ratio).rounded()))
        let outH = max(1, Int((logicalH * ratio).rounded()))

        let cfg = SCStreamConfiguration()
        cfg.width = outW
        cfg.height = outH
        cfg.showsCursor = true
        cfg.scalesToFit = true

        let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let samples = sampleLuma(cgImage: cgImage)
        let fp = FrameGate.dhashFingerprint(lumaSamples: samples)
        let changed = gate.shouldEmit(fingerprint: fp, nowMs: nowMs, force: force)
        let mapping = displayMapping(displayIndex: idx, outW: cgImage.width, outH: cgImage.height)

        if !changed, let cached = cachedFrame, cached.mapping.display == idx {
            return CapturedFrame(
                pngBase64: cached.pngBase64,
                mapping: mapping,
                changed: false,
                timestampMs: nowMs,
                fingerprint: String(fp, radix: 16)
            )
        }

        let pngData = try encodePNG(cgImage: cgImage)
        let frame = CapturedFrame(
            pngBase64: pngData.base64EncodedString(),
            mapping: mapping,
            changed: true,
            timestampMs: nowMs,
            fingerprint: String(fp, radix: 16)
        )
        cachedFrame = frame
        return frame
    }

    private func encodePNG(cgImage: CGImage) throws -> Data {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
            throw NSError(domain: "LiveDesktop", code: 4, userInfo: [NSLocalizedDescriptionKey: "无法创建 PNG 编码器"])
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else {
            throw NSError(domain: "LiveDesktop", code: 5, userInfo: [NSLocalizedDescriptionKey: "PNG 编码失败"])
        }
        return data as Data
    }

    private func sampleLuma(cgImage: CGImage) -> [UInt8] {
        let grid = 16
        var pixels = [UInt8](repeating: 0, count: grid * grid)
        let cs = CGColorSpaceCreateDeviceGray()
        guard let ctx = CGContext(
            data: &pixels,
            width: grid,
            height: grid,
            bitsPerComponent: 8,
            bytesPerRow: grid,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            return pixels
        }
        ctx.interpolationQuality = .low
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: grid, height: grid))
        return pixels
    }
}
