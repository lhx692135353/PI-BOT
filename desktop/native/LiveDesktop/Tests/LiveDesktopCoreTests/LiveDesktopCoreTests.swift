import XCTest
@testable import LiveDesktopCore

final class LiveDesktopCoreTests: XCTestCase {
    func testDisplayMappingRoundTripWithNegativeSecondaryOrigin() {
        let mapping = DisplayMapping(
            display: 1,
            originX: -1920,
            originY: 80,
            logicalWidth: 1920,
            logicalHeight: 1080,
            imageWidth: 1568,
            imageHeight: 882
        )
        let screen = mapping.imageToScreen(x: 784, y: 441)
        XCTAssertEqual(screen.x, -960, accuracy: 0.5)
        XCTAssertEqual(screen.y, 620, accuracy: 0.5)
        let back = mapping.screenToImage(x: screen.x, y: screen.y)
        XCTAssertEqual(back.x, 784, accuracy: 0.5)
        XCTAssertEqual(back.y, 441, accuracy: 0.5)
    }

    func testFrameGateSuppressesIdenticalFramesAndEmitsOnChange() {
        var gate = FrameGate(minChangedIntervalMs: 100)
        let f1 = FrameGate.dhashFingerprint(lumaSamples: [10, 20, 30, 40])
        let f2 = FrameGate.dhashFingerprint(lumaSamples: [10, 20, 30, 40])
        let f3 = FrameGate.dhashFingerprint(lumaSamples: [90, 20, 30, 40])
        XCTAssertTrue(gate.shouldEmit(fingerprint: f1, nowMs: 1000))
        XCTAssertFalse(gate.shouldEmit(fingerprint: f2, nowMs: 1200))
        XCTAssertFalse(gate.shouldEmit(fingerprint: f3, nowMs: 1050))
        XCTAssertTrue(gate.shouldEmit(fingerprint: f3, nowMs: 1150))
    }

    func testDoubleEscDetectorTriggersOnlyWithinWindow() {
        var detector = DoubleEscDetector(windowMs: 1000)
        XCTAssertFalse(detector.recordEsc(atMs: 1000))
        XCTAssertFalse(detector.recordEsc(atMs: 2500))
        XCTAssertTrue(detector.recordEsc(atMs: 3100))
        XCTAssertFalse(detector.recordEsc(atMs: 3300))
    }

    func testAXElementScoringPrefersExactTitleAndRole() {
        let save = AXElementRecord(ref: "#1", role: "AXButton", title: "Save", frame: FrameRect(x: 0, y: 0, width: 80, height: 30))
        let saveAs = AXElementRecord(ref: "#2", role: "AXButton", title: "Save As...", frame: FrameRect(x: 0, y: 40, width: 100, height: 30))
        let search = AXElementRecord(ref: "#3", role: "AXTextField", title: "Search", frame: FrameRect(x: 0, y: 80, width: 200, height: 30))
        XCTAssertGreaterThan(
            AXElementRecord.scoreMatch(save, query: "save", roleFilter: "button"),
            AXElementRecord.scoreMatch(saveAs, query: "save", roleFilter: "button")
        )
        XCTAssertEqual(AXElementRecord.scoreMatch(search, query: "save", roleFilter: "button"), 0)
    }
}
