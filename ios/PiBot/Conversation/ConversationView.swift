import SwiftUI
import PiBotKit

struct ConversationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppStore.self) private var store
    @Environment(VoiceCallController.self) private var voice
    @Environment(\.openURL) private var openURL
    let botId: String
    let onEdit: () -> Void
    let onFiles: () -> Void
    let onOpenBot: (String) -> Void
    @State private var error: String?
    @State private var historyLoad = HistoryLoadState()
    @State private var loadingMore = false
    @State private var olderError: String?
    /// Distances from the viewport edges to the oldest loaded and the newest message.
    @State private var topGap: CGFloat = 0
    @State private var bottomGap: CGFloat = 0
    /// Older pages wait until the newest message has been on screen once, so opening never pages through history.
    @State private var openingPin = OpeningBottomPin()
    @State private var settling = false
    @State private var settleTask: Task<Void, Never>?
    @State private var firstRow: (id: String, frame: CGRect)?
    @State private var followTail = false
    @State private var meetingMode: MeetingMode?
    @State private var capture = MeetingCapture.shared
    @State private var showLiveDesktop = false

    var body: some View {
        Group {
            if let bot = store.bot(botId) {
                content(bot)
            } else {
                VStack(spacing: 12) {
                    if historyLoad.showsSkeleton {
                        HistorySkeleton()
                    }
                    historyStatus
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .sheet(isPresented: $showLiveDesktop) {
            LiveDesktopSheet(botId: botId)
        }
        .background(Palette.paper)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Palette.paper, for: .navigationBar)
        .task(id: botId) {
            settleTask?.cancel()
            settleTask = nil
            openingPin.reset(); settling = false; firstRow = nil; olderError = nil
            historyLoad = HistoryLoadState()
            store.activeBotId = botId
            store.hydrate(botId)
            _ = try? await store.refreshMe()
            await load()
        }
        .onDisappear {
            settleTask?.cancel()
            settleTask = nil
            if store.activeBotId == botId { store.activeBotId = nil }
        }
        .task(id: historyLoad.requestID) {
            guard let requestID = historyLoad.requestID else { return }
            do {
                try await Task.sleep(nanoseconds: 50_000_000)
                historyLoad.reveal(requestID)
                try await Task.sleep(nanoseconds: 4_950_000_000)
                historyLoad.markSlow(requestID)
            } catch { /* Leaving the conversation or completing the request cancels the timer. */ }
        }
        .onChange(of: store.voiceNotice, initial: true) {
            if let notice = store.voiceNotice, !notice.trimmingCharacters(in: .whitespaces).isEmpty {
                error = notice
                store.clearVoiceNotice()
            }
        }
    }

    private func markVisibleRead() {
        guard scenePhase == .active, bottomGap < 40, openingPin.reachedBottom else { return }
        Task { try? await store.markRead(botId) }
    }

    private func load() async {
        guard !historyLoad.isLoading else { return }
        let requestID = historyLoad.begin()
        let requestedBotId = botId
        do {
            async let botTask: Void = store.refreshBot(requestedBotId)
            async let tailTask: Void = store.loadTail(requestedBotId)
            _ = try await (botTask, tailTask)
            try Task.checkCancellation()
            historyLoad.finish(requestID)
        } catch {
            // URLSession cancellation may be URLError.cancelled rather than CancellationError.
            historyLoad.finish(requestID, error: Task.isCancelled || error is CancellationError ? nil : errorText(error))
        }
    }

    @ViewBuilder private var historyStatus: some View {
        if let failure = historyLoad.error {
            VStack(spacing: 8) {
                Text("历史消息加载失败：\(failure)").foregroundStyle(Palette.danger)
                Button("重试") { Task { await load() } }
            }
            .font(.footnote)
            .multilineTextAlignment(.center)
            .padding(16)
        } else if historyLoad.isSlow {
            Text("加载较慢，仍在努力…")
                .font(.footnote).foregroundStyle(Palette.muted).padding(12)
        }
    }

    @ViewBuilder private func content(_ bot: Bot) -> some View {
        let call = store.liveCall
        VStack(spacing: 0) {
            if let call, call.local, call.botId == botId {
                CallOverlay(bot: bot, call: call, onMute: voice.setMuted, onHangup: voice.hangup)
            } else {
                if store.timeline(botId).messages.isEmpty && historyLoad.isLoading {
                    VStack(spacing: 0) {
                        if historyLoad.showsSkeleton {
                            HistorySkeleton()
                        } else {
                            Color.clear
                        }
                        historyStatus
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    messages(bot)
                    historyStatus
                }
                if let error {
                    Text(error).font(.footnote).foregroundStyle(Palette.danger)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 4)
                }
                if let call, call.botId != botId {
                    note("语音通话在另一个对话里")
                } else if let call, !call.local {
                    note("正在其他设备通话")
                }
                if capture.active {
                    Button("结束收听") { capture.stop() }
                        .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
                Composer(
                    botId: botId, botName: bot.name,
                    text: Binding(get: { store.drafts[botId] ?? "" }, set: { store.drafts[botId] = $0.isEmpty ? nil : $0 }),
                    callEnabled: !(call?.local == true || call?.botId == botId),
                    onCall: startCall,
                    meeting: { meetingMode = $0 },
                    onSend: { text, requestId, images, documents in
                        error = nil
                        followTail = true
                        do {
                            try await store.send(botId: botId, text: text, requestId: requestId, images: images, documentIds: documents)
                            return true
                        } catch {
                            self.error = errorText(error)
                            return false
                        }
                    }
                ).id(botId)
                .confirmationDialog(meetingMode == .live ? "实时翻译听哪里" : "开会听哪里", isPresented: Binding(get: { meetingMode != nil }, set: { if !$0 { meetingMode = nil } }), titleVisibility: .visible) {
                    Button("这台手机") { let mode = meetingMode; meetingMode = nil; if let mode { beginMeeting(mode, "local") } }
                    ForEach(store.devices.filter { $0.online && $0.revokedAt == nil }) { device in
                        Button(device.label) { let mode = meetingMode; meetingMode = nil; if let mode { beginMeeting(mode, device.id) } }
                    }
                    Button("取消", role: .cancel) {}
                } message: {
                    Text("电脑同时收录系统声音和麦克风，这台手机只收录麦克风。")
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .principal) {
                NowReader { now in
                    let tool = store.timeline(botId).runningTool
                    HStack(spacing: 6) {
                        SkinnedBotFace(avatar: bot.avatar, mood: bot.mood(now: now, tool: tool), size: 36, seed: seedOf(bot.id), botId: bot.id)
                        Text(bot.name).font(.headline).foregroundStyle(Palette.ink).lineLimit(1)
                    }
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button("实时桌面助手", systemImage: "macwindow.and.cursorarrow") {
                        showLiveDesktop = true
                    }
                    Button("云端桌面与文件", systemImage: "desktopcomputer") {
                        Task {
                            do { openURL(try await store.remoteDesktop(botId: botId)) } catch { self.error = errorText(error) }
                        }
                    }
                    Button("资料库", systemImage: "folder", action: onFiles)
                    Button("编辑 Bot", systemImage: "pencil", action: onEdit)
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("更多选项")
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 4)
    }

    private func startCall() {
        Task {
            if let failure = await voice.start(botId: botId) { error = failure }
        }
    }

    private func messages(_ bot: Bot) -> some View {
        let timeline = store.timeline(botId)
        let tailKey = "\(timeline.messages.last?.id ?? "")|\(timeline.messages.last?.content.count ?? 0)|\(timeline.messages.last?.status ?? "")|\(bot.pendingApprovals.count)|\(bot.activity?.summary ?? "")"
        return GeometryReader { geometry in
            let bubbleWidth = min((geometry.size.width - 40) * 0.92, 600)
            let viewport = geometry.size.height
            ScrollViewReader { proxy in
                ScrollView {
                    stack(bot, timeline: timeline, bubbleWidth: bubbleWidth, viewport: viewport, proxy: proxy)
                }
                .coordinateSpace(name: Self.scrollSpace)
                .defaultScrollAnchor(.bottom)
                .scrollDismissesKeyboard(.interactively)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 12).onChanged { value in
                        if value.translation.height > 12 {
                            openingPin.markUserDrag()
                        }
                    }
                )
                .onChange(of: openingPin.reachedBottom) { markVisibleRead(); loadMore(proxy: proxy, viewport: viewport) }
                .onChange(of: openingPin.active) { loadMore(proxy: proxy, viewport: viewport) }
                .onChange(of: timeline.messages) { markVisibleRead() }
                .onChange(of: scenePhase) { markVisibleRead() }
                .onChange(of: historyLoad.isLoading) { _, isLoading in
                    guard !isLoading, openingPin.active, !openingPin.userScrolledAway, !timeline.messages.isEmpty else { return }
                    snapToBottom(proxy)
                    scheduleOpeningFinish()
                }
                .onChange(of: tailKey) {
                    guard openingPin.shouldSnapToBottom(bottomGap: bottomGap, viewport: viewport, followTail: followTail, loadingMore: loadingMore) else { return }
                    let animated = !openingPin.active
                    followTail = false
                    if animated {
                        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
                    } else {
                        snapToBottom(proxy)
                    }
                }
                .overlay(alignment: .bottom) {
                    if bottomGap > viewport { jumpToBottom(proxy) }
                }
            }
        }
    }

    private func beginMeeting(_ mode: MeetingMode, _ target: String) {
        Task {
            do {
                let started = try await store.startMeeting(botId: botId, mode: mode == .live ? "live" : "minutes", target: target)
                guard started.capture, let session = store.session, let url = URL(string: try session.url.meetingSocket(ticket: started.ticket)) else { return }
                try await capture.start(url: url)
            } catch {
                self.error = errorText(error)
            }
        }
    }

    private func stack(_ bot: Bot, timeline: Timeline, bubbleWidth: CGFloat, viewport: CGFloat, proxy: ScrollViewProxy) -> some View {
        LazyVStack(spacing: 10) {
            if timeline.hasMore, !timeline.messages.isEmpty {
                Group {
                    if let olderError {
                        Button("\(olderError) · 点按重试") { self.olderError = nil; loadMore(proxy: proxy, viewport: viewport) }
                            .font(.footnote).foregroundStyle(Palette.muted)
                    } else {
                        ProgressView()
                    }
                }
                .frame(maxWidth: .infinity)
            }
            if timeline.loaded && timeline.messages.isEmpty && historyLoad.error == nil {
                Intro(bot: bot)
            }
            ForEach(Array(timeline.messages.enumerated()), id: \.element.id) { index, message in
                let previous = index > 0 ? timeline.messages[index - 1].content : ""
                let listening = message.role != "user" && message.status == "running" && message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (previous == "实时翻译" || previous == "开会")
                MessageRow(message: message, bubbleWidth: bubbleWidth, viewportHeight: viewport, onOpenBot: onOpenBot, listening: listening)
                    .id(message.id)
                    .background {
                        if message.id == timeline.messages.first?.id {
                            FrameReader(space: Self.scrollSpace) { firstRow = (message.id, $0) }
                        }
                    }
            }
            if let summary = bot.activity?.summary {
                NowReader { now in
                    HStack(spacing: 8) {
                        SkinnedBotFace(avatar: bot.avatar, mood: bot.mood(now: now, tool: timeline.runningTool), size: 26, seed: seedOf(bot.id), botId: bot.id)
                        Text(summary).font(.footnote).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
                }
            }
            ForEach(bot.pendingApprovals) { approval in
                ApprovalCard(approval: approval)
            }
            Color.clear.frame(height: 1).id("bottom")
        }
        // Lazy children appear and disappear unreliably; the stack's own frame is the scroll position.
        .background(FrameReader(space: Self.scrollSpace) { trackScroll($0, viewport: viewport, proxy: proxy) })
        .frame(maxWidth: 900)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
    }

    private func jumpToBottom(_ proxy: ScrollViewProxy) -> some View {
        Button {
            withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo("bottom", anchor: .bottom) }
        } label: {
            Image(systemName: "chevron.down")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Palette.ink)
                .frame(width: 38, height: 38)
                .background(Palette.card, in: Circle())
                .overlay(Circle().stroke(Palette.line, lineWidth: 1))
                .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
        }
        .accessibilityLabel("回到最新消息")
        .padding(.bottom, 12)
        .transition(.opacity)
    }

    private static let scrollSpace = "conversation-scroll"

    /// Older history starts loading this far before the top is reached.
    private static let loadAhead: CGFloat = 600

    private func snapToBottom(_ proxy: ScrollViewProxy) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            proxy.scrollTo("bottom", anchor: .bottom)
        }
    }

    private func scheduleOpeningFinish() {
        settleTask?.cancel()
        settleTask = Task {
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled else { return }
            openingPin.markSettledAtBottom()
            openingPin.finishOpening()
        }
    }

    private func trackScroll(_ frame: CGRect, viewport: CGFloat, proxy: ScrollViewProxy) {
        topGap = -frame.minY
        bottomGap = frame.maxY - viewport
        if openingPin.active, !openingPin.userScrolledAway, !loadingMore, bottomGap > 2, !store.timeline(botId).messages.isEmpty {
            snapToBottom(proxy)
            if !historyLoad.isLoading {
                scheduleOpeningFinish()
            }
            return
        }
        if bottomGap < 40, !openingPin.reachedBottom, !settling {
            // A lazy stack's first layouts use estimated heights that can look like a short history.
            settling = true
            Task {
                try? await Task.sleep(nanoseconds: 400_000_000)
                openingPin.markSettledAtBottom()
                if !historyLoad.isLoading {
                    scheduleOpeningFinish()
                }
            }
        }
        markVisibleRead()
        loadMore(proxy: proxy, viewport: viewport)
    }

    /// Older pages are prepended; keep the previously first message where it was on screen.
    private func loadMore(proxy: ScrollViewProxy, viewport: CGFloat) {
        let timeline = store.timeline(botId)
        guard openingPin.canLoadMore(isInitialLoading: historyLoad.isLoading, loadingMore: loadingMore), olderError == nil, timeline.hasMore, topGap < Self.loadAhead,
              let anchor = timeline.messages.first?.id else { return }
        let before = firstRow?.id == anchor ? firstRow?.frame : nil
        loadingMore = true
        Task {
            do {
                try await store.loadMore(botId)
                // Scrolling to the row needs the layout that already contains the older page.
                await Task.yield()
                // Aligning point y of the row with point y of the viewport puts its top at y * (viewport - height).
                if let before, abs(viewport - before.height) > 1 {
                    proxy.scrollTo(anchor, anchor: UnitPoint(x: 0.5, y: before.minY / (viewport - before.height)))
                } else {
                    proxy.scrollTo(anchor, anchor: .top)
                }
                // The restored offset lands a layout later; until then the old offset still looks like the top.
                try? await Task.sleep(nanoseconds: 150_000_000)
            } catch is CancellationError {
            } catch {
                olderError = errorText(error)
            }
            loadingMore = false
        }
    }
}

/// Reports the view's frame in a named scroll space whenever it moves.
private struct FrameReader: View {
    let space: String
    let report: (CGRect) -> Void

    var body: some View {
        GeometryReader { g in
            let frame = g.frame(in: .named(space))
            Color.clear.onChange(of: frame, initial: true) { report(frame) }
        }
    }
}

private struct Intro: View {
    let bot: Bot

    var body: some View {
        VStack(spacing: 4) {
            SkinnedBotFace(avatar: bot.avatar, mood: "happy", size: 112, seed: seedOf(bot.id), botId: bot.id)
            Text("和 \(bot.name) 打个招呼").fontWeight(.semibold).padding(.top, 8)
            Text(bot.persona.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "它会记住你们的对话。" : bot.persona)
                .font(.footnote).foregroundStyle(Palette.muted).lineLimit(4).multilineTextAlignment(.center)
            if bot.runtime == "cursor" || bot.runtime == "codex" {
                Text(bot.runtime == "cursor" ? "本机 Cursor" : "本机 Codex")
                    .font(.footnote).foregroundStyle(Palette.muted)
                if let directory = bot.cliDirectory, !directory.isEmpty {
                    Text(directory).font(.footnote).foregroundStyle(Palette.muted).lineLimit(1)
                }
                Text("电脑不在线时无法在云端运行。").font(.footnote).foregroundStyle(Palette.muted)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

/// Static bubbles respect Reduce Motion and do not affect real message scrolling or read receipts.
private struct HistorySkeleton: View {
    var body: some View {
        GeometryReader { geometry in
            VStack(spacing: 16) {
                Spacer(minLength: 0)
                ForEach(0..<5) { index in
                    HStack {
                        if index.isMultiple(of: 2) { Spacer(minLength: 40) }
                        RoundedRectangle(cornerRadius: 16)
                            .fill(Color.gray.opacity(0.15))
                            .frame(width: min(geometry.size.width * (index.isMultiple(of: 2) ? 0.55 : 0.72), 420),
                                   height: index.isMultiple(of: 2) ? 44 : 72)
                        if !index.isMultiple(of: 2) { Spacer(minLength: 40) }
                    }
                }
            }
            .padding(20)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("正在加载历史消息")
    }
}
