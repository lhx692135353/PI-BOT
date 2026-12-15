import Foundation

public enum LiveDesktopMode: String, Codable, Sendable {
    case companion
    case guide
    case background
    case drive
}

public struct DisplayMapping: Codable, Equatable, Sendable {
    public let display: Int
    public let originX: Double
    public let originY: Double
    public let logicalWidth: Double
    public let logicalHeight: Double
    public let imageWidth: Int
    public let imageHeight: Int

    public init(
        display: Int,
        originX: Double,
        originY: Double,
        logicalWidth: Double,
        logicalHeight: Double,
        imageWidth: Int,
        imageHeight: Int
    ) {
        self.display = display
        self.originX = originX
        self.originY = originY
        self.logicalWidth = logicalWidth
        self.logicalHeight = logicalHeight
        self.imageWidth = max(1, imageWidth)
        self.imageHeight = max(1, imageHeight)
    }

    public func imageToScreen(x: Double, y: Double) -> (x: Double, y: Double) {
        let sx = logicalWidth / Double(imageWidth)
        let sy = logicalHeight / Double(imageHeight)
        return (originX + x * sx, originY + y * sy)
    }

    public func screenToImage(x: Double, y: Double) -> (x: Double, y: Double) {
        let sx = Double(imageWidth) / max(1.0, logicalWidth)
        let sy = Double(imageHeight) / max(1.0, logicalHeight)
        return ((x - originX) * sx, (y - originY) * sy)
    }
}

public struct FrameRect: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var center: (x: Double, y: Double) {
        (x + width / 2.0, y + height / 2.0)
    }
}

public struct AXElementRecord: Codable, Equatable, Sendable {
    public let ref: String
    public let role: String
    public let title: String
    public let value: String?
    public let enabled: Bool
    public let frame: FrameRect
    public let imageFrame: FrameRect?
    public let appName: String?
    public let appBundleId: String?
    public let pid: Int32

    public init(
        ref: String,
        role: String,
        title: String,
        value: String? = nil,
        enabled: Bool = true,
        frame: FrameRect,
        imageFrame: FrameRect? = nil,
        appName: String? = nil,
        appBundleId: String? = nil,
        pid: Int32 = 0
    ) {
        self.ref = ref
        self.role = role
        self.title = title
        self.value = value
        self.enabled = enabled
        self.frame = frame
        self.imageFrame = imageFrame
        self.appName = appName
        self.appBundleId = appBundleId
        self.pid = pid
    }

    public static func scoreMatch(_ element: AXElementRecord, query: String, roleFilter: String? = nil) -> Int {
        if let rf = roleFilter, !rf.isEmpty {
            if !element.role.lowercased().contains(rf.lowercased()) {
                return 0
            }
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return element.enabled ? 1 : 0 }
        let title = element.title.lowercased()
        let val = (element.value ?? "").lowercased()
        let role = element.role.lowercased()
        var score = 0
        if title == q { score += 100 }
        else if title.hasPrefix(q) { score += 70 }
        else if title.contains(q) { score += 50 }
        if !val.isEmpty {
            if val == q { score += 60 }
            else if val.contains(q) { score += 30 }
        }
        let tokens = q.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if tokens.count > 1 {
            let haystack = "\(title) \(val) \(role)"
            let hits = tokens.filter { haystack.contains($0) }.count
            if hits == tokens.count { score += 45 }
            else if hits > 0 { score += hits * 10 }
        }
        if role.contains(q) { score += 15 }
        if element.enabled && score > 0 { score += 5 }
        return score
    }
}

public struct FrameGate: Sendable {
    public private(set) var lastFingerprint: UInt64?
    public private(set) var lastChangedAtMs: Int64 = 0
    public let minChangedIntervalMs: Int64

    public init(minChangedIntervalMs: Int64 = 120) {
        self.minChangedIntervalMs = minChangedIntervalMs
    }

    public static func dhashFingerprint(lumaSamples: [UInt8]) -> UInt64 {
        var h: UInt64 = 14695981039346656037
        for b in lumaSamples {
            h ^= UInt64(b >> 3)
            h &*= 1099511628211
        }
        return h
    }

    public mutating func shouldEmit(fingerprint: UInt64, nowMs: Int64, force: Bool = false) -> Bool {
        if force || lastFingerprint == nil {
            lastFingerprint = fingerprint
            lastChangedAtMs = nowMs
            return true
        }
        if fingerprint != lastFingerprint && (nowMs - lastChangedAtMs) >= minChangedIntervalMs {
            lastFingerprint = fingerprint
            lastChangedAtMs = nowMs
            return true
        }
        return false
    }
}

public struct DoubleEscDetector: Sendable {
    public let windowMs: Int64
    private var lastEscAtMs: Int64?

    public init(windowMs: Int64 = 1000) {
        self.windowMs = windowMs
    }

    public mutating func recordEsc(atMs nowMs: Int64) -> Bool {
        guard let prev = lastEscAtMs else {
            lastEscAtMs = nowMs
            return false
        }
        if nowMs >= prev && (nowMs - prev) <= windowMs {
            lastEscAtMs = nil
            return true
        }
        lastEscAtMs = nowMs
        return false
    }
}

public enum GuideAnnotationKind: String, Codable, Sendable {
    case point
    case circle
    case arrow
    case highlight
    case clear
}

public struct GuideAnnotation: Codable, Equatable, Sendable {
    public let kind: GuideAnnotationKind
    public let x: Double?
    public let y: Double?
    public let x2: Double?
    public let y2: Double?
    public let width: Double?
    public let height: Double?
    public let radius: Double?
    public let label: String?
    public let ttlMs: Int?

    public init(
        kind: GuideAnnotationKind,
        x: Double? = nil,
        y: Double? = nil,
        x2: Double? = nil,
        y2: Double? = nil,
        width: Double? = nil,
        height: Double? = nil,
        radius: Double? = nil,
        label: String? = nil,
        ttlMs: Int? = nil
    ) {
        self.kind = kind
        self.x = x
        self.y = y
        self.x2 = x2
        self.y2 = y2
        self.width = width
        self.height = height
        self.radius = radius
        self.label = label
        self.ttlMs = ttlMs
    }
}
