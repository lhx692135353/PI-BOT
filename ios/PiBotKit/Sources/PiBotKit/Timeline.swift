import Foundation

public let pendingMessagePrefix = "pending:"

public extension Message {
    var isPending: Bool { id.hasPrefix(pendingMessagePrefix) }
}

/// One bot's loaded timeline: messages in `seq` order, plus whether older pages exist.
public struct Timeline: Hashable, Sendable {
    public var messages: [Message]
    public var hasMore: Bool
    public var loaded: Bool

    public init(messages: [Message] = [], hasMore: Bool = false, loaded: Bool = false) {
        self.messages = messages; self.hasMore = hasMore; self.loaded = loaded
    }

    /// Union by id (newer copies win), ordered by seq.
    public func merge(_ incoming: [Message], hasMore: Bool? = nil) -> Timeline {
        var order: [String] = []
        var byId: [String: Message] = [:]
        for m in messages + incoming {
            if byId[m.id] == nil { order.append(m.id) }
            if (m.streamSeq ?? -1)>=(byId[m.id]?.streamSeq ?? -1) {byId[m.id] = m}
        }
        let merged = order.compactMap { byId[$0] }.enumerated().sorted { a, b in
            a.element.seq != b.element.seq ? a.element.seq < b.element.seq : a.offset < b.offset
        }.map(\.element)
        return Timeline(messages: merged, hasMore: hasMore ?? self.hasMore, loaded: true)
    }

    /// Appends optimistic placeholder messages while a send request is in flight, without marking history loaded.
    public func appendOptimistic(_ optimistic: [Message]) -> Timeline {
        var order: [String] = []
        var byId: [String: Message] = [:]
        for m in messages + optimistic {
            if byId[m.id] == nil { order.append(m.id) }
            byId[m.id] = m
        }
        let merged = order.compactMap { byId[$0] }.enumerated().sorted { a, b in
            a.element.seq != b.element.seq ? a.element.seq < b.element.seq : a.offset < b.offset
        }.map(\.element)
        return Timeline(messages: merged, hasMore: hasMore, loaded: loaded)
    }

    /// Removes optimistic placeholders and optionally merges confirmed server messages.
    public func settleOptimistic(removing ids: Set<String>, confirmed: [Message] = []) -> Timeline {
        let kept = messages.filter { !ids.contains($0.id) }
        if confirmed.isEmpty {
            return Timeline(messages: kept, hasMore: hasMore, loaded: loaded)
        }
        return Timeline(messages: kept, hasMore: hasMore, loaded: loaded).merge(confirmed)
    }

    /// The newest page. One that cannot reach what is shown replaces it, so no gap is ever displayed.
    /// Pending optimistic messages are always preserved until settled.
    public func mergeTail(_ page: [Message], hasMore pageHasMore: Bool) -> Timeline {
        let pending = messages.filter(\.isPending)
        let settled = messages.filter { !$0.isPending }
        if let first = page.first, let newest = settled.last, pageHasMore, first.seq > newest.seq {
            return Timeline(messages: (page + pending).sorted { $0.seq < $1.seq }, hasMore: true, loaded: true)
        }
        guard let oldest = settled.first else {
            return Timeline(messages: pending, hasMore: pageHasMore, loaded: true).merge(page, hasMore: pageHasMore)
        }
        if let first = page.first, first.seq <= oldest.seq { return merge(page, hasMore: pageHasMore) }
        return merge(page)
    }

    /// An older page requested before `beforeId`; ignored when the timeline was replaced while it loaded.
    public func mergeOlder(before beforeId: String, _ page: [Message], hasMore pageHasMore: Bool) -> Timeline {
        messages.first?.id == beforeId ? merge(page, hasMore: pageHasMore) : self
    }

    /// Streaming text for a running reply; ignored once the message has finished.
    public func applyDelta(messageId: String, content: String) -> Timeline {
        guard let i = messages.firstIndex(where: { $0.id == messageId }), messages[i].status == "running", messages[i].streamSeq == nil else { return self }
        var copy = self
        copy.messages[i].content = content
        return copy
    }

    public var oldestSeq: Int? { messages.first?.seq }

    /// Tool the bot is running right now, for the character's mood.
    public var runningTool: String? {
        messages.last { $0.status == "running" }?.tools.last { $0.state == "running" }?.name
    }
}

private let isoFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
private let isoPlain: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
}()

public func parseDate(_ iso: String?) -> Date? {
    guard let iso, !iso.isEmpty else { return nil }
    return isoFractional.date(from: iso) ?? isoPlain.date(from: iso)
}

public func epochMillis(_ iso: String?) -> Int64? {
    parseDate(iso).map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
}

extension Bot {
    public func mood(now: Int64 = nowMillis(), tool: String? = nil) -> String {
        moodFor(
            status: activity?.status ?? latestRun?.status,
            tool: activity?.tool ?? tool,
            finishedAt: epochMillis(latestRun?.finishedAt),
            lastActiveAt: epochMillis(lastActiveAt),
            now: now
        )
    }

    /// One-line status under a bot's name in lists.
    public func statusLine(now: Int64 = nowMillis()) -> String {
        if let summary = activity?.summary { return summary }
        if !pendingApprovals.isEmpty { return "等你批准…" }
        switch latestRun?.status {
        case "queued": return "排队中…"
        case "running": return latestRun?.executor == "cloud" ? "在云端思考…" : "工作中…"
        case "waiting_approval": return "等你批准…"
        case "failed": if lastMessage?.status == "failed" { return "出错了" }
        default: break
        }
        if mood(now: now) == "sleeping" {
            return "睡着了 · " + (epochMillis(lastActiveAt).flatMap { sleepLabel($0, now: now) } ?? "")
        }
        let preview = lastMessage.map { plainPreview($0.preview) } ?? ""
        return preview.isEmpty ? "还没有对话，打个招呼吧" : preview
    }

    public var hasActiveWork: Bool {
        latestRun?.active == true || !activeTasks.isEmpty || (activity?.runningCount ?? 0) > 0 || (activity?.queuedCount ?? 0) > 0
    }
}

private let previewPrefix = try! NSRegularExpression(pattern: "^(#{1,6}|[-*+>]|\\d+[.)])\\s+")

/// First meaningful line of a reply without Markdown marks.
public func plainPreview(_ text: String) -> String {
    for raw in text.components(separatedBy: "\n") {
        var line = raw.trimmingCharacters(in: .whitespaces)
        line = previewPrefix.stringByReplacingMatches(in: line, range: NSRange(line.startIndex..., in: line), withTemplate: "")
        line = line.replacingOccurrences(of: "`", with: "").replacingOccurrences(of: "**", with: "").trimmingCharacters(in: .whitespaces)
        if !line.isEmpty && !line.hasPrefix("|") { return line }
    }
    return ""
}

public let toolLabels: [String: String] = [
    "list_files": "查看目录",
    "read_file": "读取文件",
    "search_files": "搜索文件",
    "write_file": "写入文件",
    "edit_file": "修改文件",
    "file_transfer": "传输文件",
    "run_command": "执行命令",
    "command_exec": "执行命令",
    "command_poll": "查看命令输出",
    "browser": "操作浏览器",
    "desktop_screenshot": "截取桌面",
    "desktop_input": "操控桌面",
    "coding_cli": "调用编程 CLI",
    "phone_adb": "操作手机",
    "artifact": "登记文件",
    "request_outside_access": "申请访问",
    "web_search": "联网搜索",
    "ask_agent": "委托智能体",
    "get_ui_catalog": "查看界面组件",
    "show_ui": "展示交互界面",
]

public func toolLabel(_ name: String) -> String { toolLabels[name] ?? (name.isEmpty ? "工具" : name) }

/// Header above a message another bot wrote into this timeline.
public func relayLabel(_ from: FromBot) -> String { from.kind == "report" ? "\(from.name) 的回报" : "来自 \(from.name) 的委托" }

private let delegationStates = ["queued": "排队中", "running": "进行中", "completed": "已完成", "failed": "未完成", "cancelled": "已取消"]

/// Chip under a reply for each bot it handed work to.
public func delegationLabel(_ task: AgentTaskRef) -> String {
    let state = task.mode == "report" && task.status == "running" ? "完成后回报" : (delegationStates[task.status] ?? task.status)
    return "交给了 \(task.botName) · \(state)"
}

public func taskStateLabel(_ status: String) -> String {
    switch status {
    case "queued": return "排队中"
    case "running": return "进行中"
    case "waiting_approval": return "等你批准"
    case "completed": return "已完成"
    case "cancelled": return "已取消"
    default: return "未完成"
    }
}

public func humanSize(_ bytes: Int64) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    if bytes < 1024 * 1024 { return String(format: "%.1f KB", Double(bytes) / 1024) }
    return String(format: "%.1f MB", Double(bytes) / 1024 / 1024)
}

extension Timeline {
 public mutating func applyStream(_ e:JSONValue) {
  guard e["reset"]?.boolValue == true,e["offset"]?.intValue == 0,
    let seq=e["seq"]?.intValue,seq>=0,let id=e["message_id"]?.stringValue,
    let raw=e["message"],let data=try? JSONEncoder().encode(raw),var message=try? JSONDecoder().decode(Message.self,from:data),
    message.id==id,message.role=="assistant",let text=e["text"]?.stringValue,let status=e["status"]?.stringValue else {return}
  if let prev=messages.first(where:{$0.id==id}) {
   guard (prev.streamSeq ?? -1)<seq, !(prev.status != "running" && status=="running") else {return}
  }
  message.content=text;message.status=status;message.streamSeq=seq
  messages.removeAll{$0.id==id};messages.append(message);messages.sort{$0.seq<$1.seq}
 }
}
extension Message {
 public var liveReplySegments:[ReplySegment] {
  guard status=="running",!content.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else {return replySegments}
  if let answer=replySegments.lastIndex(where:{$0.phase=="answer"}) {
   var list=replySegments;list[answer].text=content;return list
  }
  return replySegments+[ReplySegment(id:id+":stream",text:content,phase:"answer",createdAt:createdAt)]
 }
}
