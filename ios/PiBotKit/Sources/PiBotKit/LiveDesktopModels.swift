import Foundation

public enum LiveDesktopMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case companion
    case guide
    case background
    case drive

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .companion: return "陪伴"
        case .guide: return "教学"
        case .background: return "后台"
        case .drive: return "接管"
        }
    }
}

public struct LiveDesktopSessionState: Decodable, Equatable, Sendable {
    public let active: Bool
    public let mode: LiveDesktopMode
    public let targetApp: String?
    public let privateMode: Bool
    public let paused: Bool
    public let pauseReason: String?

    enum CodingKeys: String, CodingKey {
        case active, mode, targetApp, privateMode, paused, pauseReason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        active = (try? c.decode(Bool.self, forKey: .active)) ?? false
        mode = (try? c.decode(LiveDesktopMode.self, forKey: .mode)) ?? .companion
        targetApp = try? c.decode(String.self, forKey: .targetApp)
        privateMode = (try? c.decode(Bool.self, forKey: .privateMode)) ?? false
        paused = (try? c.decode(Bool.self, forKey: .paused)) ?? false
        pauseReason = try? c.decode(String.self, forKey: .pauseReason)
    }
}

public struct LiveDesktopStatusResponse: Decodable, Equatable, Sendable {
    public let available: Bool
    public let inputAvailable: Bool
    public let persistent: Bool?
    public let takeover: Bool?
    public let takeoverReason: String?
    public let session: LiveDesktopSessionState

    enum CodingKeys: String, CodingKey {
        case available, inputAvailable, persistent, takeover
        case takeoverReason = "takeover_reason"
        case session
    }
}

public struct LiveDesktopElement: Decodable, Equatable, Identifiable, Sendable {
    public var id: String { ref }
    public let ref: String
    public let role: String
    public let title: String
    public let enabled: Bool?
}

public struct LiveDesktopImage: Decodable, Equatable, Sendable {
    public let mime: String
    public let data: String
}

public struct LiveDesktopObservation: Decodable, Equatable, Sendable {
    public let changed: Bool?
    public let width: Int?
    public let height: Int?
    public let app: String?
    public let mode: LiveDesktopMode?
    public let paused: Bool?
    public let elements: [LiveDesktopElement]?
    public let image: LiveDesktopImage?
}
