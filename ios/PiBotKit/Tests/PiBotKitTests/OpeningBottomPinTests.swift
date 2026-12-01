import XCTest
@testable import PiBotKit

final class OpeningBottomPinTests: XCTestCase {
    func testOpeningKeepsSnappingEvenWhenContentGrowsPastHalfViewport() {
        var pin = OpeningBottomPin()
        XCTAssertTrue(pin.shouldSnapToBottom(bottomGap: 900, viewport: 700, followTail: false, loadingMore: false))
        XCTAssertFalse(pin.canLoadMore(isInitialLoading: false, loadingMore: false))

        pin.markSettledAtBottom()
        XCTAssertFalse(pin.canLoadMore(isInitialLoading: false, loadingMore: false))

        pin.finishOpening()
        XCTAssertTrue(pin.canLoadMore(isInitialLoading: false, loadingMore: false))
        XCTAssertFalse(pin.shouldSnapToBottom(bottomGap: 900, viewport: 700, followTail: false, loadingMore: false))
        XCTAssertTrue(pin.shouldSnapToBottom(bottomGap: 120, viewport: 700, followTail: false, loadingMore: false))
    }

    func testUserScrollUpDisablesOpeningPin() {
        var pin = OpeningBottomPin()
        pin.markUserInteraction(bottomGap: 20)
        XCTAssertTrue(pin.active)

        pin.markUserInteraction(bottomGap: 120)
        XCTAssertFalse(pin.active)
        XCTAssertTrue(pin.userScrolledAway)
        XCTAssertFalse(pin.shouldSnapToBottom(bottomGap: 500, viewport: 700, followTail: false, loadingMore: false))
        XCTAssertTrue(pin.shouldSnapToBottom(bottomGap: 500, viewport: 700, followTail: true, loadingMore: false))
    }

    func testLoadingMoreNeverSnapsToBottom() {
        let pin = OpeningBottomPin()
        XCTAssertFalse(pin.shouldSnapToBottom(bottomGap: 0, viewport: 700, followTail: true, loadingMore: true))
    }

    func testResetRestoresInitialPinState() {
        var pin = OpeningBottomPin()
        pin.markSettledAtBottom()
        pin.markUserInteraction(bottomGap: 200)
        pin.finishOpening()
        pin.reset()
        XCTAssertTrue(pin.active)
        XCTAssertFalse(pin.userScrolledAway)
        XCTAssertFalse(pin.reachedBottom)
    }
}
