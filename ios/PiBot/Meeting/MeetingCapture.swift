import AVFoundation
import Observation

enum MeetingMode { case live, minutes }

/// Sends this phone's microphone as 16 kHz PCM. System audio stays on computers.
@MainActor
@Observable
final class MeetingCapture {
    static let shared = MeetingCapture()
    private(set) var active = false
    @ObservationIgnored private var audio: MeetingMic?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?

    func start(url: URL) async throws {
        stop()
        guard await AVAudioApplication.requestRecordPermission() else { throw MeetingCaptureError.microphone }
        let task = URLSession.shared.webSocketTask(with: url)
        let mic = MeetingMic()
        try mic.start()
        mic.socket = task
        socket = task
        audio = mic
        active = true
        task.resume()
    }

    func stop() {
        if socket != nil { socket?.send(.string(#"{"type":"stop"}"#)) { _ in } }
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        audio?.stop()
        audio = nil
        active = false
    }
}

enum MeetingCaptureError: Error { case microphone }

private final class MeetingMic: @unchecked Sendable {
    private let engine = AVAudioEngine()
    private let wire = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
    var socket: URLSessionWebSocketTask?

    func start() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        try session.setActive(true)
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, let converter = AVAudioConverter(from: format, to: wire) else { throw MeetingCaptureError.microphone }
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 10), format: format) { [weak self] buffer, _ in
            self?.send(buffer, converter: converter)
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func send(_ buffer: AVAudioPCMBuffer, converter: AVAudioConverter) {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16_000 / buffer.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: wire, frameCapacity: capacity) else { return }
        var fed = false
        var failure: NSError?
        converter.convert(to: out, error: &failure) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard failure == nil, out.frameLength > 0, let samples = out.int16ChannelData?[0] else { return }
        let data = Data(bytes: samples, count: Int(out.frameLength) * 2)
        socket?.send(.data(data)) { _ in }
    }
}
