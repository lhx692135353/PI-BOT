import Foundation

/// Pure state machine deciding whether a newly opened conversation should still snap to the bottom.
/// While opening, asynchronous loads (disk hydration, `loadTail`, WebView/image height expansion) can grow
/// content after the initial layout. Keeping the viewport pinned to the bottom until the user scrolls away
/// or the opening window settles prevents landing mid-history.
public struct OpeningBottomPin: Equatable, Sendable {
    public private(set) var active: Bool
    public private(set) var userScrolledAway = false
    public private(set) var reachedBottom = false

    public init(active: Bool = true) {
        self.active = active
    }

    public mutating func reset() {
        active = true
        userScrolledAway = false
        reachedBottom = false
    }

    /// Call whenever the user manually scrolls or drags the conversation.
    public mutating func markUserInteraction(bottomGap: CGFloat) {
        if bottomGap > 40 {
            userScrolledAway = true
            active = false
        }
    }

    /// Call when the user explicitly begins dragging the scroll view during opening.
    public mutating func markUserDrag() {
        userScrolledAway = true
        active = false
    }

    /// Call when the bottom sentinel has settled within the viewport.
    public mutating func markSettledAtBottom() {
        reachedBottom = true
    }

    /// Call when initial history loading has finished and the settle window has passed.
    public mutating func finishOpening() {
        active = false
    }

    /// Whether a layout/content growth or tail update should force-scroll to the bottom.
    public func shouldSnapToBottom(
        bottomGap: CGFloat,
        viewport: CGFloat,
        followTail: Bool,
        loadingMore: Bool
    ) -> Bool {
        guard !loadingMore else { return false }
        if followTail { return true }
        if active && !userScrolledAway { return true }
        return viewport > 0 && bottomGap < viewport / 2
    }

    /// Whether older-page loading is allowed to trigger.
    public func canLoadMore(isInitialLoading: Bool, loadingMore: Bool) -> Bool {
        !isInitialLoading && !loadingMore && reachedBottom && !active
    }
}
