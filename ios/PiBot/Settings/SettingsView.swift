import SwiftUI
import PiBotKit

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(SkinStore.self) private var skinStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var removing: Device?
    @State private var hasDeviceSnapshot = false
    @State private var deviceRefreshError: String?
    @State private var error: String?
    @State private var changing = false
    @State private var pstack: Bool?
    @State private var savingPstack = false
    @State private var savingSkin = false

    private var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 10) {
                        ForEach(AppSkin.allCases) { option in
                            let selected = skinStore.skin == option
                            Button {
                                guard !selected, !savingSkin else { return }
                                savingSkin = true
                                skinStore.skin = option
                                Task {
                                    defer { savingSkin = false }
                                    do {
                                        let prefs = try await store.setPreferences(skin: option.rawValue)
                                        skinStore.applyFromServer(prefs.skin)
                                    } catch is CancellationError {}
                                    catch { self.error = errorText(error) }
                                }
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(option.label)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Palette.ink)
                                    Text(option.subtitle)
                                        .font(.caption2)
                                        .foregroundStyle(Palette.muted)
                                        .multilineTextAlignment(.leading)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                                .background(selected ? Palette.accentSoft : Palette.paper, in: RoundedRectangle(cornerRadius: 12))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12)
                                        .stroke(selected ? Palette.accent : Palette.line, lineWidth: selected ? 2 : 1)
                                )
                            }
                            .buttonStyle(.plain)
                            .disabled(savingSkin)
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))

                    if skinStore.skin == .ironman {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 10) {
                                ForEach(armorModels) { armor in
                                    VStack(spacing: 3) {
                                        IronManAvatarView(seed: armor.code, mood: "happy", size: 38, armorIndex: armor.id)
                                        Text(armor.code).font(.system(size: 10)).foregroundStyle(Palette.muted)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        Button("预览启动动画") {
                            dismiss()
                            skinStore.previewIntro()
                        }
                    }
                } header: {
                    Text("外观与皮肤 · 随账号多端同步")
                } footer: {
                    if skinStore.skin == .ironman {
                        Text("每个 Bot 按 ID 固定分配一款机甲头像，切回默认皮肤即可恢复原头像。")
                    }
                }
                Section("账号") {
                    LabeledContent("用户", value: store.session?.user.shownName ?? "")
                    LabeledContent("服务器", value: store.session?.serverUrl ?? "")
                    LabeledContent("实时连接", value: store.live ? "已连接" : "未连接")
                }
                Section("开发") {
                    Toggle("Pi 写代码时使用 pstack", isOn: Binding(get: { pstack ?? false }, set: { enabled in
                        savingPstack = true
                        Task {
                            defer { savingPstack = false }
                            do { pstack = try await store.setPreferences(enabled).pstackEnabled }
                            catch is CancellationError {}
                            catch { self.error = errorText(error) }
                        }
                    })).disabled(pstack == nil || savingPstack)
                }
                Section {
                    let active = store.devices.filter { $0.revokedAt == nil }.uniqued()
                    if let cloud = store.cloudComputer {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(cloud.label)
                            Text("Linux · \(cloud.online ? "在线" : "准备中") · 资料库").font(.caption).foregroundStyle(Palette.muted)
                        }
                    }
                    if active.isEmpty && store.cloudComputer == nil {
                        Text("在 Mac 或 Linux 上安装 Pi Bot，并用同一个账号登录，即可添加执行电脑。").font(.subheadline).foregroundStyle(Palette.muted)
                    }
                    ForEach(active) { device in
                        HStack(alignment: .top) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(device.label)
                                Text("\(device.platformLabel) · \(device.online ? "在线" : "离线")").font(.caption).foregroundStyle(Palette.muted)
                                let labels = hasDeviceSnapshot ? device.liveCapabilityLabels : []
                                if !labels.isEmpty {
                                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 76), spacing: 4, alignment: .leading)], alignment: .leading, spacing: 4) {
                                        ForEach(labels, id: \.self) { label in
                                            Text(label)
                                                .font(.caption)
                                                .foregroundStyle(Palette.muted)
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 3)
                                                .background(Palette.chip, in: Capsule())
                                        }
                                    }
                                    .padding(.top, 4)
                                }
                            }
                            Spacer()
                            Button("解绑", role: .destructive) { removing = device }.buttonStyle(.borderless)
                        }
                    }
                    if let deviceRefreshError { Text(deviceRefreshError).foregroundStyle(Palette.danger) }
                    if let error { Text(error).foregroundStyle(Palette.danger) }
                } header: {
                    Text("执行电脑")
                } footer: {
                    Text("任务默认在云端电脑上执行，需要你电脑上的文件或应用时才用那台电脑。资料库以云端电脑为准，电脑资料库里生成的文件会同步一份到云端。")
                }
                Section {
                    Button("修改密码") { changing = true }
                    Button("退出登录", role: .destructive) {
                        dismiss()
                        store.logout()
                    }
                }
                SavedAuthorizationsSection()
                Section {
                } footer: {
                    Text("Pi Bot \(version)")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.paper)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .alert("解绑「\(removing?.label ?? "")」？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { device in
                Button("解绑", role: .destructive) {
                    Task {
                        do { try await store.revokeDevice(device.id) } catch { self.error = errorText(error) }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: { _ in
                Text("文件会保留；新任务会选择其他可用机器。依赖该电脑文件的任务将暂时无法执行。")
            }
            .sheet(isPresented: $changing) { PasswordSheet() }
        }
        .task {
            do {
                let prefs = try await store.preferences()
                pstack = prefs.pstackEnabled
                skinStore.applyFromServer(prefs.skin)
            } catch is CancellationError {} catch { self.error = errorText(error) }
        }
        .task(id: scenePhase) {
            hasDeviceSnapshot = false
            guard scenePhase == .active else { return }
            // Presence events cover connects/disconnects, not feature changes on an open connection.
            while !Task.isCancelled {
                do {
                    try await store.refreshMe()
                    guard !Task.isCancelled else { return }
                    hasDeviceSnapshot = true
                    deviceRefreshError = nil
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    hasDeviceSnapshot = false
                    deviceRefreshError = errorText(error)
                }
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
    }
}

private struct PasswordSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var old = ""
    @State private var new = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                SecureField("原密码", text: $old).textContentType(.password)
                SecureField("新密码（至少 8 位）", text: $new).textContentType(.newPassword)
                if let error { Text(error).foregroundStyle(Palette.danger) }
            }
            .navigationTitle("修改密码")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        busy = true
                        Task {
                            defer { busy = false }
                            do {
                                try await store.changePassword(old: old, new: new)
                                dismiss()
                            } catch {
                                self.error = errorText(error)
                            }
                        }
                    }
                    .disabled(busy || old.isEmpty || new.count < 8)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

/// Read grants the user saved from approval cards, plus the audit log.
private struct SavedAuthorizationsSection: View {
    @Environment(AppStore.self) private var store
    @State private var rules: [SavedAuthorization] = []
    @State private var logs: [AuthorizationLog] = []
    @State private var error: String?
    @State private var busy = false
    @State private var removing: SavedAuthorization?
    @State private var showLogs = false

    var body: some View {
        Section {
            if let error { Text(error).foregroundStyle(Palette.danger) }
            if !busy && error == nil && rules.isEmpty { Text("暂无已保存授权。").foregroundStyle(Palette.muted) }
            ForEach(rules) { rule in
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("\(rule.targetLabel) · \(operationLabel(rule.operation))")
                        Text(rule.resource + (rule.resourceType == "directory" ? "（含子路径）" : "")).font(.subheadline)
                        Text("保存于 \(rule.createdAt)" + (rule.lastUsedAt.map { " · 最近使用 \($0)" } ?? ""))
                            .font(.caption).foregroundStyle(Palette.muted)
                    }
                    Spacer()
                    Button("撤销", role: .destructive) { removing = rule }.buttonStyle(.borderless).disabled(busy)
                }
            }
            Button(busy ? "正在加载…" : "刷新授权") { Task { await refresh() } }.disabled(busy)
            Button(showLogs ? "收起授权日志" : "授权及使用日志（最近 100 条）") { showLogs.toggle() }
            if showLogs {
                ForEach(logs) { log in
                    Text("\(log.createdAt) · \(action(log.action)) · \(log.operation)\n\(log.target)\n\(log.resource)")
                        .font(.caption).foregroundStyle(Palette.muted)
                }
            }
        } header: {
            Text("已保存授权")
        } footer: {
            Text("仅当前账号、指定电脑和资源；读、写、执行和桌面操控分别保存，互不包含。每次使用由服务器验证。")
        }
        .task { await refresh() }
        .alert("撤销已保存授权？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { rule in
            Button("撤销", role: .destructive) {
                busy = true
                Task {
                    defer { busy = false }
                    do {
                        try await store.revokeAuthorization(rule.id)
                        busy = false
                        await refresh()
                    } catch {
                        self.error = errorText(error)
                    }
                }
            }
            Button("取消", role: .cancel) {}
        } message: { rule in
            Text("\(rule.targetLabel) · \(rule.resource)\n后续访问将重新确认。")
        }
    }

    private func operationLabel(_ value: String) -> String {
        switch value {
        case "write": return "写入或修改"
        case "execute": return "执行命令"
        case "desktop": return "桌面键鼠操控"
        default: return "读取"
        }
    }

    private func action(_ value: String) -> String {
        switch value {
        case "grant": return "保存授权"
        case "allow_once": return "仅本次允许"
        case "reject": return "拒绝"
        case "use": return "使用授权"
        case "revoke": return "撤销授权"
        default: return value
        }
    }

    private func refresh() async {
        if busy { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            rules = try await store.authorizations()
            logs = try await store.authorizationLogs()
        } catch is CancellationError {
        } catch {
            self.error = errorText(error)
        }
    }
}
